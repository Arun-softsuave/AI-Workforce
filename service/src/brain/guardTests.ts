import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import * as G from "../git/git.js";
import { getMeta, setMeta } from "../core/db.js";
import { recordLesson } from "./lessons.js";
import * as Knowledge from "./shared/knowledge.js";

/**
 * 3.4.3 (KAN-141): GUARD TESTS – tests that check the whole codebase, not one feature (an inventory of every route or
 * context, an architecture rule, the migration chain, a registry that must list everything). A change that adds a route,
 * a model or a migration breaks them without touching them, and the failure showed up only at the end, in CI. They are
 * found here by code, from the repository itself (no project names, no AI), and given to the lead and the builders
 * BEFORE coding, so they satisfy the rule while building.
 *
 * Static score per test file (each kind of signal counts once):
 *   walks the source tree (any language's walker / parser / reflection API)            +2
 *   names the repository's own source root as a path                                   +2
 *   reads the migration chain (the migrations folder or the migration tool's API)      +2
 *   reads a whole registry (every route, every subclass, every entry point)            +1
 *   a name hint (inventory, architecture, contract, matrix, registry, invariant…)     +1
 *   reads only fixtures                                                                −3
 * History: every distinct ticket in which the test failed far from the change (lesson "guard_test") adds +3.
 * Listed: score ≥ 4 and (≥ 2 kinds of signal, or history), at most 8; ties go to files near the plan's folders.
 * Cached per project by the hash of the test files' contents (git blob ids).
 */

export interface GuardTest { file: string; line?: number; score: number; signals: string[]; history: number }

const TEST_FILE = /(^|\/)(tests?|__tests__|specs?)\/|(^|\/)test_[^/]+\.py$|_test\.(py|go)$|\.(test|spec)\.[cm]?[jt]sx?$|(Test|Tests|IT)\.(java|kt)$|_spec\.rb$|Tests?\.cs$/;
const CODE_EXT = /\.(py|[cm]?[jt]sx?|go|java|kt|rb|cs|rs|php)$/;
const MAX_FILES = 4000, MAX_BYTES = 200_000, MAX_LIST = 8;

const WALK = /\bos\.walk\(|\bos\.(listdir|scandir)\(|\.iterdir\(\)|\.rglob\(|\bglob\.glob\(|\bglob\(|readdirSync\(|fs\.readdir\(|globSync\(|fast-glob|\bfilepath\.(Walk|WalkDir)\(|"go\/parser"|"go\/packages"|\bFiles\.(walk|list)\(|\barchunit\b|ArchRule|ClassGraph|ClassFileImporter|\bwalkdir\b|\bsyn::|\bDir\.(glob|\[)|\bast\.parse\(|\binspect\.getmembers\(|\bpkgutil\.walk_packages\(|import\.meta\.glob|require\.context\(|ts\.createProgram\(|\bts-morph\b|ls-files|Assembly\.GetTypes\(|\.GetTypes\(\)/i;
const MIGRATION_API = /\balembic\b.*\b(ScriptDirectory|script|command|config)\b|ScriptDirectory|MigrationLoader|makemigrations|knex\.migrate|umzug|flyway|liquibase|\bgoose\b|golang-migrate|ActiveRecord::Migrat|Migrator\b|\bdown_revision\b/i;
const REGISTRY = /\b(app|router|api)\.(routes|url_map|router\.routes)\b|\burlpatterns\b|get_resolver\(|__subclasses__\(\)|\bentry_points\(|getRoutes\(|_router\.stack|\.registry\b|\bALL_[A-Z]+S\b|Rails\.application\.routes|\bmux\.Walk\(|\bchi\.Walk\(/;
const NAME_HINT = /inventory|architect|contract|matrix|registry|convention|invariant|consisten|exhaustive|completeness|catalog|all[_-]?(routes|models|roles|permissions)|import[_-]?rules|layering|migrations?[_-]?(chain|order|graph|heads?)/i;
const FIXTURES = /fixtures?[\/"'`]|testdata\//i;

/** The repository's own source roots: package / module names and top-level code folders (never tests or tooling). */
export function sourceRoots(repo: string, files: string[]): string[] {
  const roots = new Set<string>();
  const read = (f: string) => { try { return fs.readFileSync(path.join(repo, f), "utf8"); } catch { return ""; } };
  const py = /^\s*name\s*=\s*["']([\w.-]+)["']/m.exec(read("pyproject.toml"))?.[1];
  if (py) roots.add(py.replace(/-/g, "_"));
  try { const n = JSON.parse(read("package.json") || "{}").name; if (typeof n === "string" && n) roots.add(n.replace(/^@[^/]+\//, "")); } catch { /* not JSON */ }
  const mod = /^module\s+(\S+)/m.exec(read("go.mod"))?.[1];
  if (mod) roots.add(mod);
  // Java / Kotlin: the group / package the code lives in (tests name it, e.g. importPackages("com.acme"))
  const group = /^\s*group\s*=\s*["']([\w.]+)["']/m.exec(`${read("build.gradle")}\n${read("build.gradle.kts")}`)?.[1]
    ?? /<groupId>([\w.]+)<\/groupId>/.exec(read("pom.xml"))?.[1];
  if (group) roots.add(group);
  const top = new Map<string, number>();
  for (const f of files) {
    if (!CODE_EXT.test(f) || TEST_FILE.test(f)) continue;
    const seg = f.split("/");
    if (seg.length < 2) continue;
    const d = seg[0] === "src" && seg.length > 2 ? `src/${seg[1]}` : seg[0];
    if (/^(\.|node_modules|vendor|dist|build|docs?|scripts?|tools?|e2e|cypress|migrations?|alembic|bin|examples?)/i.test(d)) continue;
    top.set(d, (top.get(d) ?? 0) + 1);
  }
  for (const [d, n] of top) if (n >= 3) roots.add(d);
  return [...roots].filter((r) => r.length >= 2);
}

/** Folders that hold the migration chain (Alembic versions, Django / Rails / knex / Flyway migrations). */
export function migrationDirs(files: string[]): string[] {
  const dirs = new Set<string>();
  for (const f of files) {
    const m = /^(.*?(?:alembic\/versions|migrations|db\/migrate|migrate|flyway))\//i.exec(f);
    if (m && !TEST_FILE.test(f)) dirs.add(m[1]);
  }
  return [...dirs];
}

/** Score one test file's text. Pure – the tests call it directly. */
export function scoreGuardText(file: string, text: string, roots: string[], migDirs: string[]): { score: number; signals: string[]; line?: number } {
  const signals: string[] = [];
  let score = 0, line: number | undefined;
  const lines = text.split(/\r?\n/);
  const at = (re: RegExp) => { const i = lines.findIndex((l) => re.test(l)); return i < 0 ? undefined : i + 1; };
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const walk = WALK.test(text);
  if (walk) { score += 2; signals.push("walks the source tree"); line ??= at(WALK); }
  const rootRe = roots.length ? new RegExp(`["'\`](?:\\.\\/)?(?:${roots.map(esc).join("|")})(?:["'\`]|\\/)|\\b(?:Path|path\\.join|filepath\\.Join|Paths\\.get)\\([^)]*["'\`](?:${roots.map(esc).join("|")})["'\`]`) : undefined;
  const ownRoot = !!rootRe && rootRe.test(text);
  if (ownRoot) { score += 2; signals.push("names the repository's own source root"); line ??= at(rootRe!); }
  const migRe = migDirs.length ? new RegExp(migDirs.map((d) => esc(d.split("/").slice(-2).join("/"))).join("|")) : undefined;
  const mig = MIGRATION_API.test(text) || (!!migRe && migRe.test(text));
  if (mig) { score += 2; signals.push("reads the migration chain"); line ??= at(MIGRATION_API) ?? (migRe ? at(migRe) : undefined); }
  if (REGISTRY.test(text)) { score += 1; signals.push("reads a whole registry"); line ??= at(REGISTRY); }
  if (NAME_HINT.test(path.basename(file))) { score += 1; signals.push("its name says it checks the whole codebase"); }
  if (FIXTURES.test(text) && !walk && !ownRoot && !mig) { score -= 3; signals.push("reads fixtures only"); }
  return { score, signals, line };
}

/** History: per test file, how many distinct tickets it failed in far from the change (lessons of kind guard_test). */
function historyCounts(projectId: string | undefined): Map<string, number> {
  const out = new Map<string, number>();
  if (!projectId) return out;
  try { for (const l of Knowledge.lessonList(projectId, { all: true })) if (l.kind === "guard_test" && l.key.startsWith("guard:")) out.set(l.key.slice(6), l.seen); } catch { /* no lessons */ }
  return out;
}

/** The guard tests of a repository, ranked (cached per project and test-file contents). */
export function guardTests(repo: string, projectId?: string, opts: { nearFolders?: string[]; max?: number } = {}): GuardTest[] {
  if (!repo || !fs.existsSync(repo)) return [];
  const staged = G.git(repo, ["ls-files", "-s"], { allowFail: true }).split("\n").filter(Boolean);
  const all = staged.map((l) => l.split("\t")[1]).filter(Boolean).map((f) => f.replace(/\\/g, "/"));
  const tests = staged.filter((l) => { const f = l.split("\t")[1] ?? ""; return TEST_FILE.test(f) && CODE_EXT.test(f); }).slice(0, MAX_FILES);
  const hash = crypto.createHash("sha256").update(tests.join("\n")).digest("hex").slice(0, 32);
  const key = projectId ? `ci.guardTests:${projectId}` : undefined;
  let scored: GuardTest[] | undefined;
  if (key) { try { const c = JSON.parse(getMeta(key) ?? "null"); if (c?.hash === hash) scored = c.list; } catch { /* unreadable */ } }
  if (!scored) {
    const roots = sourceRoots(repo, all);
    const migs = migrationDirs(all);
    scored = [];
    for (const l of tests) {
      const file = l.split("\t")[1];
      let text = "";
      try { const st = fs.statSync(path.join(repo, file)); if (st.size > MAX_BYTES) continue; text = fs.readFileSync(path.join(repo, file), "utf8"); } catch { continue; }
      const s = scoreGuardText(file, text, roots, migs);
      if (s.score > 0) scored.push({ file, line: s.line, score: s.score, signals: s.signals, history: 0 });
    }
    if (key) { try { setMeta(key, JSON.stringify({ hash, list: scored })); } catch { /* cache only */ } }
  }
  const hist = historyCounts(projectId);
  const withHist = new Map(scored.map((g) => [g.file, { ...g }]));
  for (const [file, seen] of hist) {
    if (!all.includes(file)) continue;
    const g = withHist.get(file) ?? { file, score: 0, signals: [], history: 0 };
    g.history = seen; withHist.set(file, g);
  }
  const near = (f: string) => (opts.nearFolders ?? []).some((d) => d && f.split("/").slice(0, -1).some((_, i, a) => d.replace(/\/+$/, "").endsWith(a.slice(0, i + 1).join("/"))));
  return [...withHist.values()]
    .map((g) => ({ ...g, score: g.score + 3 * g.history }))
    .filter((g) => g.score >= 4 && (g.signals.filter((s) => s !== "reads fixtures only").length >= 2 || g.history > 0))
    .sort((a, b) => b.score - a.score || Number(near(b.file)) - Number(near(a.file)) || a.file.localeCompare(b.file))
    .slice(0, opts.max ?? MAX_LIST);
}

/** One line per guard test, for the briefs. */
export function guardTestLines(list: GuardTest[]): string[] {
  return list.map((g) => `- ${g.file}${g.line ? `:${g.line}` : ""} – ${[...g.signals.filter((s) => s !== "reads fixtures only"), ...(g.history ? [`failed far from the change in ${g.history} earlier ticket${g.history === 1 ? "" : "s"}`] : [])].join("; ")}`);
}

/**
 * After a full CI run: a failing test far from the change (its file not changed and not one of the change's own tests) is
 * remembered as a guard test of the repository – the next ticket gets it before coding. Failures the base has too are not
 * passed in (ci_checks leaves them out); one count per ticket.
 */
export function noteGuardFailures(projectId: string, failingFiles: string[], changed: string[], ownTests: string[], source: string): number {
  let n = 0;
  const near = new Set([...changed, ...ownTests].map((f) => f.replace(/\\/g, "/")));
  const stems = new Set(changed.map((f) => path.basename(f).replace(/\.[^.]+$/, "").toLowerCase()).filter((s) => s.length >= 3));
  for (const f0 of new Set(failingFiles)) {
    const f = f0.replace(/\\/g, "/");
    if (!TEST_FILE.test(f) || near.has(f)) continue;
    const stem = path.basename(f).replace(/\.[^.]+$/, "").replace(/^test_|_test$|\.(test|spec)$/g, "").toLowerCase();
    if (stems.has(stem)) continue;
    if (recordLesson(projectId, { kind: "guard_test", source, key: `guard:${f}`, text: `In this repo, ${f} failed on a change that did not touch it – it checks the whole codebase (a guard test): run it while building.` })) n++;
  }
  return n;
}
