import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { applyCiFacts, factsForFolder } from "./repoFacts.js";

/**
 * What the repository's CI runs on a pull request, read from .github/workflows (no AI, no tokens).
 * Used to fix a failing PR correctly: a lint or test failure is fixed by the plugin; a check that needs a person
 * (a re-recorded baseline, a paid evaluation, a secret, a deployment) is reported, never faked.
 */

export type CiKind = "lint" | "format" | "types" | "test" | "security" | "build" | "baseline" | "eval" | "deploy" | "other";
/** auto: the plugin may fix it · careful: fix only code, never the expectations · human: report what is needed. */
export type CiFixable = "auto" | "careful" | "human";

export interface CiJob {
  workflow: string;          // file name
  workflowName: string;
  job: string;               // job id
  name: string;              // what GitHub shows as the check name
  kinds: CiKind[];
  commands: string[];        // run: lines (first line of each, trimmed)
  actions: string[];         // uses: lines
  secrets: string[];         // secrets.* referenced (names only – never values)
  /** 3.4.6 (B13): the secrets the job's own commands see (run steps, job / workflow env) – one used only by an action
   *  (a coverage upload token) does not stop the tests running here. Absent in older saved summaries: `secrets` counts. */
  runSecrets?: string[];
  services: string[];        // e.g. postgres, redis
  onPullRequest: boolean;
  fixable: CiFixable;
  localCommand?: string;     // a command that reproduces it on this computer, when one exists
  /** Every line of every run: step, in order (multi-line steps kept) – what reproducing the job runs. */
  runs?: string[];
  /** 3.4.2: the same lines per step, with the folder each step runs in (defaults.run / the step's working-directory). */
  runSteps?: { dir?: string; lines: string[] }[];
  /** The job's own env: (literal values only – never secrets). */
  env?: Record<string, string>;
  /** 3.5.1: each run step's own env: (literal values only) – e.g. a DATABASE_URL set on the test step. */
  stepEnvs?: Record<string, string>[];
  /** Its service containers: image, env and port mapping – started locally in Docker to reproduce the job. */
  serviceSpecs?: { name: string; image: string; env: Record<string, string>; ports: { host: number; container: number }[]; /** 2.6.7: the workflow's --health-* options */ health?: string[] }[];
  /** The workflow runs only when a changed file matches one of these (on.pull_request.paths); empty = always. */
  paths?: string[];
  /** 3.4.7: the job joins files other jobs uploaded (its download-artifact action) – it can only run on GitHub. */
  needsArtifacts?: string;
}

/**
 * 3.4.7: a step whose `if:` is true only after a failure (`failure()`, `cancelled()`, or a result / outcome compared with
 * 'failure' / 'cancelled' / 'skipped') – a guard that fails the job when an earlier job failed. Not when the condition is
 * negated (`!contains(…, 'failure')`, `!= 'failure'`): that one runs in a healthy run.
 */
export function failureOnlyStep(s: any): boolean {
  const cond = typeof s?.if === "string" ? s.if : "";
  if (!cond) return false;
  const fail = /\b(failure|cancelled)\(\)|['"](failure|cancelled|skipped)['"]/i.test(cond);
  const negated = /!\s*\(?\s*(contains|failure|cancelled)\b|!=\s*['"](failure|cancelled|skipped)['"]|\bsuccess\(\)/i.test(cond);
  return fail && !negated;
}

export interface CiPipeline { files: string[]; jobs: CiJob[]; detectedAt: string }

const KIND_RULES: { kind: CiKind; re: RegExp }[] = [
  { kind: "baseline", re: /\b(baselines?|golden|replay|cassettes?|snapshots?[- ](update|record))\b/i },
  { kind: "eval", re: /\b(eval(s|uation)?|llm[-_ ]?judge|benchmark)\b/i },
  { kind: "deploy", re: /\b(deploy|release|publish|terraform apply|helm upgrade|kubectl apply|vercel|netlify|aws\s+(s3|ecs|lambda))\b/i },
  { kind: "format", re: /\b(ruff format|black\b|prettier|isort|gofmt|format(:check)?\b)/i },
  { kind: "lint", re: /\b(ruff( check)?|flake8|pylint|eslint|lint\b|golangci|stylelint|biome)/i },
  { kind: "types", re: /\b(mypy|pyright|tsc\b|type-?check)/i },
  { kind: "security", re: /\b(gitleaks|trufflehog|trivy|bandit|pip-audit|safety check|npm audit|snyk|codeql|semgrep|dependency[- ]?(review|scan|check)|secret[- ]?scan|osv-scanner)/i },
  { kind: "test", re: /\b(pytest|unittest|jest|vitest|mocha|playwright test|cypress|go test|npm (run )?test|pnpm test|yarn test|coverage)\b/i },
  { kind: "build", re: /\b(build|docker build|compile|bundle)\b/i },
];

/** Secrets that only a person can provide or that cost money – a check that needs them can't be "fixed" by editing code. */
const PAID_OR_PRIVATE = /(ANTHROPIC|OPENAI|GEMINI|MISTRAL|COHERE|AWS|AZURE|GCP|GOOGLE|STRIPE|DEPLOY|PROD|VERCEL|NETLIFY|SUPABASE_SERVICE)/i;

export function kindsOf(text: string): CiKind[] {
  const out = KIND_RULES.filter((r) => r.re.test(text)).map((r) => r.kind);
  return out.length ? [...new Set(out)] : ["other"];
}

function asList(x: unknown): string[] {
  if (!x) return [];
  if (typeof x === "string") return [x];
  if (Array.isArray(x)) return x.map(String);
  if (typeof x === "object") return Object.keys(x as object);
  return [];
}

/** Most matrix combinations of one job reproduced here (GitHub allows 256; a bigger matrix is left to GitHub CI). */
export const MAX_MATRIX = 16;

/**
 * 3.3.1: the combinations of a job's `strategy.matrix`, as GitHub builds them – every axis crossed, `exclude` removed,
 * `include` entries extending the combinations they match (or added as new ones). [] when there is no matrix; undefined
 * when the matrix cannot be read here (an expression such as fromJSON(...), or more than MAX_MATRIX combinations).
 * 8 Dec (KAN-141): the backend's tests ran as `pytest ${{ matrix.args }}` over 6 combinations; without expanding them the
 * pytest step was dropped and the job "passed" having run only its set-up.
 */
export function matrixCombos(strategy: any): Record<string, string>[] | undefined {
  const m = strategy?.matrix;
  if (m === undefined || m === null) return [];
  if (typeof m !== "object" || Array.isArray(m)) return undefined;
  const scalar = (v: unknown) => v !== null && typeof v !== "object";
  const axes = Object.entries<any>(m).filter(([k]) => k !== "include" && k !== "exclude");
  if (axes.some(([, v]) => !Array.isArray(v))) return undefined;            // an axis given as an expression
  let combos: Record<string, string>[] = axes.length ? [{}] : [];
  for (const [k, vals] of axes) combos = combos.flatMap((c) => (vals as unknown[]).filter(scalar).map((v) => ({ ...c, [k]: String(v) })));
  const entries = (x: unknown): Record<string, string>[] | undefined => {
    if (x === undefined) return [];
    if (!Array.isArray(x)) return undefined;
    return x.filter((e) => e && typeof e === "object").map((e) => Object.fromEntries(Object.entries<any>(e).filter(([, v]) => scalar(v)).map(([k, v]) => [k, String(v)])));
  };
  const exclude = entries(m.exclude);
  const include = entries(m.include);
  if (!exclude || !include) return undefined;
  combos = combos.filter((c) => !exclude.some((e) => Object.entries(e).every(([k, v]) => c[k] === v)));
  const axisNames = new Set(axes.map(([k]) => k));
  const base = combos.map((c) => ({ ...c }));
  for (const inc of include) {
    // GitHub: an include extends every original combination whose axis values it does not overwrite; else it is added
    const axisPart = Object.entries(inc).filter(([k]) => axisNames.has(k));
    const hits = axes.length ? base.map((c, i) => ({ c, i })).filter(({ c }) => axisPart.every(([k, v]) => c[k] === v)) : [];
    if (hits.length && axisPart.length) for (const { i } of hits) combos[i] = { ...combos[i], ...inc };
    else combos.push({ ...inc });
  }
  return combos.length > MAX_MATRIX ? undefined : combos;
}

/** A job (any YAML value) with `${{ matrix.X }}` and `${{ strategy.job-index / job-total }}` filled in for one combination. */
export function withMatrix<T>(value: T, combo: Record<string, string>, index: number, total: number): T {
  const sub = (s: string) => s
    .replace(/\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}/g, (all, k) => (k in combo ? combo[k] : all))
    .replace(/\$\{\{\s*strategy\.job-index\s*\}\}/g, String(index))
    .replace(/\$\{\{\s*strategy\.job-total\s*\}\}/g, String(total));
  const walk = (v: any): any => typeof v === "string" ? sub(v) : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  return walk(value);
}

export function parseWorkflow(file: string, text: string): CiJob[] {
  let doc: any;
  try { doc = YAML.parse(text); } catch { return []; }
  if (!doc || typeof doc !== "object") return [];
  const on = doc.on ?? doc[true as any];          // YAML 1.1 parsers read `on:` as true
  const triggers = asList(on);
  const onPullRequest = triggers.some((t) => /pull_request/.test(t));
  const wfName = String(doc.name ?? path.basename(file));
  const jobs: CiJob[] = [];
  // 3.3.1: a matrix job is one job per combination (GitHub shows each as its own check: "Tests (shard 1/4)")
  const expanded: [string, any][] = [];
  for (const [id, j0] of Object.entries<any>(doc.jobs ?? {})) {
    if (!j0 || typeof j0 !== "object") continue;
    const combos = matrixCombos(j0.strategy);
    if (!combos?.length) { expanded.push([id, j0]); continue; }      // no matrix, or one this computer cannot read (left as is)
    combos.forEach((c, i) => expanded.push([id, withMatrix(j0, c, i, combos.length)]));
  }
  for (const [id, j] of expanded) {
    if (!j || typeof j !== "object") continue;
    // 3.4.7 (KAN-141): a step that runs only when something failed ("Fail if a test job did not pass": `if: failure()`,
    // `contains(needs.*.result, 'failure')` → `exit 1`) never runs in a healthy run – it was run here unconditionally
    const steps: any[] = (Array.isArray(j.steps) ? j.steps : []).filter((s: any) => !failureOnlyStep(s));
    // 3.4.7 (KAN-141): a job that joins what OTHER jobs uploaded (needs + actions/download-artifact: coverage combine,
    // merged test reports) has nothing to join on this computer – the files exist only on GitHub
    const needsList = asList(j.needs);
    const artifactAction = needsList.length ? steps.map((s) => String(s?.uses ?? "")).find((u) => /^actions\/download-artifact@/i.test(u)) : undefined;
    const commands = steps.filter((s) => typeof s?.run === "string").map((s) => String(s.run).trim().split("\n")[0].trim()).filter(Boolean);
    const actions = steps.filter((s) => typeof s?.uses === "string").map((s) => String(s.uses));
    const stepNames = steps.map((s) => String(s?.name ?? "")).join(" ");
    const whole = YAML.stringify(j);
    const secretNames = (t: string) => [...new Set([...t.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]).filter((s) => s !== "GITHUB_TOKEN"))];
    const secrets = secretNames(whole);
    const runSecrets = secretNames(YAML.stringify({ env: j.env ?? null, wfEnv: doc.env ?? null, defaults: j.defaults ?? null, steps: steps.filter((s) => typeof s?.run === "string") }));
    const services = Object.keys(j.services ?? {});
    const name = String(j.name ?? id).replace(/\$\{\{[^}]*\}\}/g, "").trim() || id;
    const kinds = kindsOf(`${name} ${id} ${stepNames} ${commands.join(" ")} ${actions.join(" ")}`);
    const usesPaid = secrets.some((s) => PAID_OR_PRIVATE.test(s));
    // A lint / format / types job is not "needs a person" just because one helper step mentions an eval or a
    // baseline (e.g. "Check eval scenarios have not leaked into prompts"); only its own name can say so.
    const humanKind = (k: CiKind) => k === "baseline" || k === "eval" || k === "deploy";
    const codeQuality = kinds.some((k) => ["lint", "format", "types"].includes(k));
    const human = codeQuality ? kindsOf(`${name} ${id}`).some(humanKind) : kinds.some(humanKind);
    const fixable: CiFixable =
      human || (usesPaid && !codeQuality) ? "human"
      : kinds.some((k) => k === "test" || k === "security" || k === "build") ? "careful"
      : kinds.some((k) => k === "lint" || k === "format" || k === "types") ? "auto" : "careful";
    // the first command that does the job's real work is the one to reproduce locally
    const local = fixable !== "human" ? commands.find((c) => kindsOf(c).some((k) => kinds.includes(k) && k !== "other") && !/\b(install|setup|apt-get|pip install|npm ci|uv sync)\b/i.test(c)) : undefined;
    // what reproducing the job needs: every run line, its literal env, its service containers, the workflow's path filter
    const runs = steps.filter((s) => typeof s?.run === "string").flatMap((s) => String(s.run).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")));
    // 3.4.2: a monorepo's job runs in a folder (defaults.run.working-directory of the workflow or the job, or the step's own)
    const wd = (x: any) => (typeof x?.run?.["working-directory"] === "string" ? String(x.run["working-directory"]) : undefined);
    const jobDir = wd(j.defaults) ?? wd(doc.defaults);
    const runSteps = steps.filter((s) => typeof s?.run === "string").map((s) => ({
      dir: typeof s["working-directory"] === "string" ? String(s["working-directory"]) : jobDir,
      lines: String(s.run).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")),
    }));
    const literal = (o: any): Record<string, string> => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== null && typeof v !== "object" && !/\$\{\{/.test(String(v))).map(([k, v]) => [k, String(v)]));
    const env = { ...literal(doc.env), ...literal(j.env) };
    const serviceSpecs = Object.entries<any>(j.services ?? {}).map(([sname, sv]) => ({
      name: sname, image: String(sv?.image ?? ""), env: literal(sv?.env), health: healthOptions(sv?.options),
      ports: asList(sv?.ports).map((p) => /^(\d+):(\d+)$/.exec(String(p).trim())).filter((m): m is RegExpExecArray => !!m).map((m) => ({ host: Number(m[1]), container: Number(m[2]) })),
    })).filter((x) => x.image && !/\$\{\{/.test(x.image));
    const stepEnvs = steps.filter((s) => typeof s?.run === "string" && s?.env && typeof s.env === "object").map((s) => literal(s.env)).filter((e) => Object.keys(e).length);
    const prOn = on && typeof on === "object" && !Array.isArray(on) ? (on.pull_request ?? on.pull_request_target) : undefined;
    const paths = asList(prOn?.paths).filter((p) => !p.startsWith("!"));
    jobs.push({ workflow: path.basename(file), workflowName: wfName, job: id, name, kinds, commands: commands.slice(0, 12), actions: actions.slice(0, 12), secrets, runSecrets, services, onPullRequest, fixable, localCommand: local, runs: runs.slice(0, 40), runSteps, env, ...(stepEnvs.length ? { stepEnvs } : {}), serviceSpecs, paths, ...(artifactAction ? { needsArtifacts: artifactAction } : {}) });
  }
  return jobs;
}

export function detectCiPipeline(repo: string, opts: { raw?: boolean } = {}): CiPipeline | undefined {
  const dir = path.join(repo, ".github", "workflows");
  if (!fs.existsSync(dir)) return undefined;
  const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f)).sort();
  const jobs = files.flatMap((f) => { try { return parseWorkflow(f, fs.readFileSync(path.join(dir, f), "utf8")); } catch { return []; } });
  const parsed = { files, jobs, detectedAt: new Date().toISOString() };
  // 3.0: what each job really is, as Claude decided it for these exact workflows (brain/repoFacts.ts) – else the word rules
  return opts.raw ? parsed : applyCiFacts(parsed, factsForFolder(repo));
}

/** The pipeline job a failing GitHub check belongs to ("Lint & Format" or "CI / lint (3.12)"). */
export function jobForCheck(ci: CiPipeline | undefined, checkName: string): CiJob | undefined {
  if (!ci) return undefined;
  const norm = (s: string) => s.toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  const n = norm(checkName);
  return ci.jobs.find((j) => norm(j.name) === n || norm(j.job) === n || n.endsWith(norm(j.name)) || n.endsWith(norm(j.job)))
    ?? ci.jobs.find((j) => n.includes(norm(j.name)) || norm(j.name).includes(n));
}

export function ciSummaryLines(ci: CiPipeline | undefined): string[] {
  if (!ci || !ci.jobs.length) return ["CI: no GitHub Actions workflows found"];
  const label = { auto: "the plugin fixes it", careful: "fix the code, never weaken the check", human: "needs a person – reported, never faked" } as const;
  return ci.jobs.filter((j) => j.onPullRequest).map((j) =>
    `CI "${j.name}" (${j.kinds.join("/")}): ${label[j.fixable]}${j.localCommand ? ` · local: \`${j.localCommand}\`` : ""}${j.services.length ? ` · services: ${j.services.join(", ")}` : ""}${j.secrets.length ? ` · secrets: ${j.secrets.join(", ")}` : ""}`);
}

// ------------------------------------------------------------------ the same checks as CI, before the PR (19 Nov)

/**
 * The repository's own CI jobs that run on a pull request, as they run on THIS computer – so a PR is only raised when
 * they already pass here (19 Nov: CI ran `mypy app/`, an E2E suite and a regression eval the plugin never ran). Read
 * from .github/workflows at the moment of the check (the branch's own CI), never written per project:
 *   - set-up steps (install, checkout, uv sync, npm ci, browser installs…) are left out – the folder is set up already
 *   - a Python tool run through a runner (uv run / poetry run / pipenv run / python -m) runs with the repository's own
 *     Python, so the same tool versions are used without touching the user's environment
 *   - `NAME="$OTHER" command` prefixes become that command's environment
 *   - jobs that need SERVICE containers (postgres, redis…) are reproduced with the same images in Docker on free ports;
 *     the job's settings that point at localhost:<port> are pointed at them (only with `withServices` – the final check)
 *   - a job runs only when the change touches its workflow's path filter, like on GitHub
 *   - jobs with secrets, deploys and security scans are not reproduced; they are named in the PR instead
 * Each job is one unit: the caller gives every job a clean folder (CI jobs start from a fresh checkout).
 */
/**
 * 2.6.7: a service's own readiness check from the workflow (`options: --health-cmd "clamdscan --ping 1" --health-interval
 * 10s …`). Only the --health-* flags are taken – nothing else in `options` ever reaches docker. GitHub waits for
 * "healthy" before a job's steps start; the plugin does the same (26 Nov: clamd opened its port minutes before it could
 * scan, the job ran too early and KAN-90 paused twice on "connection refused").
 */
export function healthOptions(options: unknown): string[] {
  const text = typeof options === "string" ? options : "";
  const out: string[] = [];
  for (const m of text.matchAll(/--(health-cmd|health-interval|health-timeout|health-retries|health-start-period)(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/g)) {
    const v = m[2] ?? m[3] ?? m[4] ?? "";
    if (v && !/\$\{\{/.test(v)) out.push(`--${m[1]}`, v);
  }
  return out;
}

/** Seconds in a docker duration ("10s", "2m", "1m30s", "500ms"); undefined when unreadable. */
export function durationSeconds(v: string | undefined): number | undefined {
  if (!v) return undefined;
  let total = 0, any = false;
  for (const m of v.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)) { any = true; total += Number(m[1]) * (m[2] === "ms" ? 0.001 : m[2] === "s" ? 1 : m[2] === "m" ? 60 : 3600); }
  return any ? total : undefined;
}

export interface LocalCiStep { command: string; env: Record<string, string>; /** 3.4.2: the folder it runs in, relative to the repository root */ cwd?: string }

/** `cd to` from the folder `from` (both inside the repository): `..` steps back up; undefined when it leaves the repository. */
export function joinSubdir(from: string | undefined, to: string): string | undefined {
  const t = to.trim().replace(/\\/g, "/");
  if (/\$\{\{|\$[A-Za-z_]|^\/|^[A-Za-z]:|^~/.test(t)) return undefined;
  const parts = (from ? from.split("/") : []);
  for (const seg of t.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") { if (!parts.length) return undefined; parts.pop(); } else parts.push(seg);
  }
  return parts.join("/");
}

/** A CI working directory as a safe folder inside the repository ("" = the root); undefined when it can't be used here. */
export function repoSubdir(dir: string | undefined): string | undefined {
  if (dir === undefined) return "";
  const d = dir.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!d || d === ".") return "";
  if (/\$\{\{|\$[A-Za-z_]|^\/|^[A-Za-z]:|(^|\/)\.\.(\/|$)|^~/.test(d)) return undefined;
  return d;
}
export interface LocalCiJob { job: string; kinds: CiKind[]; fixable: CiFixable; steps: LocalCiStep[]; env: Record<string, string>; services: NonNullable<CiJob["serviceSpecs"]> }

const SETUP = /^\s*(#|pip3? install|python3? -m pip install|uv sync|uv pip|poetry install|pipenv (install|sync)|npm (ci|install)\b|pnpm (install|i)\b|yarn( install)?\s*$|yarn install|corepack|npx playwright install|playwright install|apt(-get)?\b|sudo\b|curl\b|wget\b|echo\b|cd\b|export\b|mkdir\b|cp\b|mv\b|tar\b|chmod\b|git\b|cat\b|ls\b|docker\b|aws\b|gh\b)/i;
const NOT_HERE: CiKind[] = ["deploy", "security"];

/** Dependency manifests and lockfiles – the only files that can change what a dependency scan reports. */
export const DEPENDENCY_FILE = /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|pyproject\.toml|uv\.lock|poetry\.lock|Pipfile(\.lock)?|requirements[^/]*\.(txt|in)|setup\.(py|cfg)|go\.(mod|sum)|Cargo\.(toml|lock)|Gemfile(\.lock)?|composer\.(json|lock)|pom\.xml|build\.gradle(\.kts)?)$/i;
/** A CI job that audits the dependencies (npm audit, pip-audit, osv-scanner…) – not a secret or code scan. */
export function isDependencyScan(j: Pick<CiJob, "name" | "job" | "commands">): boolean {
  return /\b(npm audit|pnpm audit|yarn (npm )?audit|pip-audit|safety check|osv-scanner|bundler?-audit|cargo audit|govulncheck|dependency[- ]?(review|scan|check|audit)|vulnerab)/i.test(`${j.name} ${j.job} ${j.commands.join(" ")}`);
}

/** Lines of a `run:` block joined where they continue (`cmd \` + next line), as the CI shell runs them. */
export function joinContinuations(lines: string[]): string[] {
  const out: string[] = [];
  let cur = "";
  for (const l of lines) {
    const t = l.trim();
    if (/\\$/.test(t)) { cur += `${t.replace(/\s*\\$/, "")} `; continue; }
    out.push(`${cur}${t}`.trim());
    cur = "";
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** A CI job that is not reproduced here because a step doing its real work cannot run on this computer. */
export interface SkippedCiJob { job: string; kinds: CiKind[]; command: string; reason: string }

/** The kinds of real work a CI step does (the set-up and "other" steps are not counted). */
const WORK: CiKind[] = ["lint", "format", "types", "build", "test", "eval", "baseline"];

/** 3.5: the kinds of CI work the quick local check runs (seconds to minutes, no services) – everything else is GitHub's. */
export const QUICK_KINDS: CiKind[] = ["lint", "format", "types"];
/** 3.5: the kinds whose steps never run in the quick local check (the whole suite, builds, E2E, evals, recorded results). */
const HEAVY_KINDS: CiKind[] = ["test", "build", "eval", "baseline"];

/** 3.5: a CI job the quick local check leaves to GitHub's CI on the PR. */
export interface GithubOnlyJob { job: string; kinds: CiKind[] }

export function localCiJobs(ci: CiPipeline | undefined, python?: string, opts: { withServices?: boolean; changedFiles?: string[]; /** 3.3.1: jobs left out because a work step can't run here */ skipped?: SkippedCiJob[];
  /** 3.5: only the lint / format / type steps of the jobs (workflow.localCi "quick"); the rest is listed in githubOnly */ quick?: boolean; githubOnly?: GithubOnlyJob[] } = {}): LocalCiJob[] {
  const out: LocalCiJob[] = [];
  const toGithub = (j: CiJob) => { if (!opts.githubOnly?.some((x) => x.job === j.name)) opts.githubOnly?.push({ job: j.name, kinds: j.kinds }); };
  for (const j of ci?.jobs ?? []) {
    // 3.5 (quick): a job with no lint / format / type work, or one that needs service containers, is GitHub's
    if (opts.quick && j.onPullRequest && !j.kinds.some((k) => NOT_HERE.includes(k)) && (!j.kinds.some((k) => QUICK_KINDS.includes(k)) || j.services.length)) { toGithub(j); continue; }
    if (opts.quick && !j.kinds.some((k) => QUICK_KINDS.includes(k))) continue;
    // a dependency scan runs here only when the change touches the dependencies – otherwise its answer is the base
    // branch's answer (20 Nov: scans were never run locally; a new package with a known CVE would fail only on the PR)
    const depScan = j.kinds.includes("security") && isDependencyScan(j) && !!opts.changedFiles?.some((f) => DEPENDENCY_FILE.test(f));
    if (!j.onPullRequest || (!depScan && j.kinds.some((k) => NOT_HERE.includes(k)))) continue;
    if (!depScan && !j.kinds.some((k) => ["lint", "format", "types", "build", "test", "eval", "baseline"].includes(k))) continue;
    // 3.4.6 (B13): a job whose own commands need a secret is named (never silently missing); one whose secret only an
    // action uses (e.g. a coverage upload) still runs here – the action is GitHub's part
    const needs = j.runSecrets ?? j.secrets;
    if (needs.length) { opts.skipped?.push({ job: j.name, kinds: j.kinds, command: needs.map((x) => `secrets.${x}`).join(", "), reason: `its commands need the secret${needs.length > 1 ? "s" : ""} ${needs.join(", ")}` }); continue; }
    // 3.4.7: a job that joins other jobs' uploads (coverage combine, merged reports) – named, GitHub CI runs it
    if (j.needsArtifacts) { opts.skipped?.push({ job: j.name, kinds: j.kinds, command: j.needsArtifacts, reason: "it joins the files other CI jobs upload (download-artifact) – they exist only on GitHub" }); continue; }
    const services = j.serviceSpecs ?? [];
    if (j.services.length && (!opts.withServices || services.length < j.services.length)) continue;   // services only at the final check
    if (j.paths?.length && opts.changedFiles && !opts.changedFiles.some((f) => j.paths!.some((p) => globToRegExp(p).test(f)))) continue;
    const steps: LocalCiStep[] = [];
    const seen = new Set<string>();
    // 3.3.1 (8 Dec, KAN-141): a step that does the job's REAL work (its tests, lint, types, build) and cannot run here must
    // not be dropped quietly – the job would "pass" having run only its set-up. The whole job is then left to GitHub CI
    // and named (opts.skipped), never counted as passed.
    let blocked: { command: string; reason: string } | undefined;
    const workKinds = opts.quick ? QUICK_KINDS : WORK;
    const work = (c: string) => kindsOf(c).some((k) => workKinds.includes(k) && j.kinds.includes(k));
    const stepList = j.runSteps?.length ? j.runSteps : [{ dir: undefined, lines: j.runs ?? j.commands }];
    for (const st of stepList) {
    let dir = repoSubdir(st.dir);
    if (dir === undefined) {
      const w = st.lines.find((l) => work(l));
      if (w) { blocked = { command: w, reason: `it runs in the folder ${st.dir}, which can't be found from the CI file alone` }; break; }
      continue;
    }
    for (const raw0 of joinContinuations(st.lines)) {
      // 3.4.2: `cd folder` moves the rest of this step into that folder; `cd folder && cmd` runs cmd there
      let raw = raw0;
      const cdOnly = /^cd\s+("[^"]+"|'[^']+'|\S+)\s*$/.exec(raw.trim());
      if (cdOnly) {
        dir = joinSubdir(dir, cdOnly[1].replace(/^["']|["']$/g, ""));
        if (dir === undefined) break;
        continue;
      }
      const cdAnd = /^cd\s+("[^"]+"|'[^']+'|[^\s&]+)\s*&&\s*(.+)$/.exec(raw.trim());
      let here = dir;
      if (cdAnd && !/&&/.test(cdAnd[2])) {
        const sub = joinSubdir(dir, cdAnd[1].replace(/^["']|["']$/g, ""));
        if (sub !== undefined) { here = sub; raw = cdAnd[2]; }
      }
      const c = raw.trim().replace(/\s*\\$/, "");
      if (!c || SETUP.test(c)) continue;                                                        // set-up
      if (/\$\{\{|\|\||&&|>\s*\S|\s\|\s/.test(c)) {                                             // CI-only expressions, pipes / redirects
        if (work(c)) { blocked = { command: c, reason: /\$\{\{/.test(c) ? `it needs the CI expression ${/\$\{\{[^}]*\}\}/.exec(c)![0]}` : "it needs the CI shell (pipes, redirects or chained commands)" }; break; }
        continue;
      }
      const { env, rest } = envPrefix(c, { ...(j.env ?? {}) });
      if (/\$[A-Za-z_]/.test(rest)) {                                                           // still needs the CI shell
        if (work(c)) { blocked = { command: c, reason: `it needs the CI shell variable ${/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/.exec(rest)![0]}` }; break; }
        continue;
      }
      // CI's scratch folder (/tmp/…) is this computer's temp folder
      const cmd0 = localCommand(rest, python)?.replace(/(^|[\s="'])\/tmp\//g, `$1${os.tmpdir().replace(/\\/g, "/")}/`);
      const cmd = cmd0 === undefined ? undefined : quotesForShell(cmd0);
      if (!cmd) {
        if (work(c)) { blocked = { command: c, reason: "no working Python was found for it on this computer" }; break; }
        continue;
      }
      // 3.5 (quick): the job's test / build / eval steps are GitHub's – only its lint / format / type steps run here
      if (opts.quick && kindsOf(c).some((k) => HEAVY_KINDS.includes(k)) && !kindsOf(c).some((k) => QUICK_KINDS.includes(k))) continue;
      const sig = `${here ?? ""}|${cmd}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      steps.push({ command: cmd, env, ...(here ? { cwd: here } : {}) });
    }
    if (blocked) break;
    if (dir === undefined) {
      const rest = st.lines.find((l) => work(l));
      if (rest) { blocked = { command: rest, reason: "it moves to a folder that can't be found from the CI file alone" }; break; }
    }
    }
    // 3.4.2: a job whose real work is done by an action (uses: …) has no command to run here – named, never dropped
    if (!blocked && !steps.length) {
      const act = j.actions.find((a) => kindsOf(a).some((k) => WORK.includes(k) && j.kinds.includes(k)))
        ?? j.actions.find((a) => !/^actions\/(checkout|setup-|cache|upload-artifact|download-artifact)|setup|cache/i.test(a));
      if (act) blocked = { command: act, reason: `it runs through the action ${act.split("@")[0]}` };
    }
    if (blocked) {
      if (!opts.skipped?.some((x) => x.job === j.name)) opts.skipped?.push({ job: j.name, kinds: j.kinds, ...blocked });
      continue;
    }
    // 3.5 (quick): nothing of the cheap kinds left to run here – the job is GitHub's; a job with heavy steps too is
    // ALSO GitHub's for the rest of its work
    // (a step named only by its job – `npm run check` in a "Lint" job – counts when the job does no heavy work)
    const quickStep = (x: LocalCiStep) => kindsOf(x.command).some((k) => QUICK_KINDS.includes(k)) || (!j.kinds.some((k) => HEAVY_KINDS.includes(k)) && kindsOf(x.command).join() === "other");
    if (opts.quick && !steps.some(quickStep)) { toGithub(j); continue; }
    if (opts.quick && j.kinds.some((k) => HEAVY_KINDS.includes(k))) toGithub(j);
    // the same job in two workflows (e.g. ci.yml and deploy.yml) runs once
    const sigOf = (ss: LocalCiStep[]) => ss.map((x) => `${x.cwd ?? ""}>${x.command}`).join("|");
    const sig = `${j.name}|${sigOf(steps)}`;
    if (steps.length && !out.some((o) => `${o.job}|${sigOf(o.steps)}` === sig)) out.push({ job: j.name, kinds: j.kinds, fixable: j.fixable, steps, env: j.env ?? {}, services: j.services.length ? services : [] });
  }
  return out;
}

/** The lint / format / types / build / test commands as a flat list (kept for callers and reports). */
export function localCiChecks(ci: CiPipeline | undefined, python?: string): { job: string; command: string }[] {
  return localCiJobs(ci, python).flatMap((j) => j.steps.map((s) => ({ job: j.job, command: s.command })));
}

/** `A="$B" C=x cmd …` → the command and its environment (values may name the job's env as $B / ${B}). */
export function envPrefix(c: string, jobEnv: Record<string, string>): { env: Record<string, string>; rest: string } {
  const env: Record<string, string> = {};
  let rest = c;
  for (;;) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=("([^"]*)"|'([^']*)'|(\S*))\s+/.exec(rest);
    if (!m) break;
    const v = (m[3] ?? m[4] ?? m[5] ?? "").replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_x, k) => env[k] ?? jobEnv[k] ?? "");
    env[m[1]] = v;
    rest = rest.slice(m[0].length);
  }
  return { env, rest };
}

/**
 * 3.3.1: a CI line written for a POSIX shell, made safe for cmd.exe (which runs commands on Windows): 'single-quoted'
 * arguments become "double-quoted" – cmd.exe does not treat ' as a quote, so `-m 'not slow and not db'` reached pytest
 * as four words. Text inside "double quotes" (e.g. a `python -c "...'x'..."` script) is left exactly as written. A
 * single-quoted part that holds a double quote stays as is. Other platforms: unchanged.
 */
export function quotesForShell(cmd: string, platform: string = process.platform): string {
  if (platform !== "win32" || !cmd.includes("'")) return cmd;
  let out = "";
  let inDouble = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === '"' && cmd[i - 1] !== "\\") { inDouble = !inDouble; out += ch; continue; }
    if (ch === "'" && !inDouble) {
      const end = cmd.indexOf("'", i + 1);
      const inner = end > i ? cmd.slice(i + 1, end) : undefined;
      if (inner !== undefined && !inner.includes('"')) { out += `"${inner}"`; i = end; continue; }
    }
    out += ch;
  }
  return out;
}

/** A CI command as it runs here: Python tools through the repository's own interpreter; JS commands unchanged. */
export function localCommand(c: string, python?: string): string | undefined {
  const py = python ? (/\s/.test(python) ? `"${python}"` : python) : undefined;
  const runner = /^(?:uv run|poetry run|pipenv run|hatch run|pdm run)\s+(.+)$/i.exec(c);
  const inner = runner ? runner[1].trim() : c;
  const pyCall = /^python3?\s+(.+)$/i.exec(inner);
  if (pyCall) return py ? `${py} ${pyCall[1]}` : undefined;
  const tool = /^(ruff|mypy|black|isort|flake8|pylint|pyright|bandit|pytest|pre-commit|pre_commit|alembic)\b(.*)$/i.exec(inner);
  if (tool) return py ? `${py} -m ${tool[1].replace("pre-commit", "pre_commit")}${tool[2]}` : (runner ? inner : c);
  if (runner) return py ? `${py} -m ${inner}` : undefined;
  return c;
}

/** CI jobs on a pull request that the plugin cannot reproduce here (secrets, scans, unknown services) – named in the PR. */
export function ciNotCheckedLocally(ci: CiPipeline | undefined, changedFiles?: string[]): string[] {
  const covered = new Set(localCiJobs(ci, "python", { withServices: true, changedFiles }).map((x) => x.job));
  const depsChanged = !!changedFiles?.some((f) => DEPENDENCY_FILE.test(f));
  return [...new Set((ci?.jobs ?? []).filter((j) => j.onPullRequest && !j.kinds.includes("deploy") && !covered.has(j.name))
    // unchanged dependencies: the scan answers exactly as on the base branch – nothing this change can break
    .filter((j) => !(changedFiles && !depsChanged && j.kinds.includes("security") && isDependencyScan(j)))
    // a path-filtered workflow this change does not touch does not run on the PR either
    .filter((j) => !(changedFiles && j.paths?.length && !changedFiles.some((f) => j.paths!.some((p) => globToRegExp(p).test(f)))))
    .map((j) => j.name))];
}

/** A workflow `paths:` glob (**, *, ?) as a regular expression on a repository-relative path. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*") { re += ".*"; i++; if (glob[i + 1] === "/") i++; }
    else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
