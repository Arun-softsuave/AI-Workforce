/**
 * Static contract scan (1.3 F0) – no model call. It reads a repository's own code and answers, with file:line evidence:
 *
 *  producerSurface(dir)  the routes the code declares (FastAPI / Flask / Django / DRF actions, Express-style routers,
 *                        Nest controllers, Next.js app/api route files and pages/api), each with the fields its response
 *                        model or literal returns (best effort), plus the event names it emits;
 *  consumerCalls(dir)    the HTTP calls a frontend makes (fetch, axios / ky / api-client methods and the repository's own
 *                        wrapper helpers), with method, path template and the fields its TypeScript types expect, plus the
 *                        event names it listens for;
 *  compareContract(...)  what does not join up: a call with no route, a wrong method, a field or event the consumer
 *                        expects that the producer never mentions, and – the case that motivated this – a route the
 *                        producer's diff changed while the consumer calls a DIFFERENT route of the same resource
 *                        ("new logic is not on the route the UI uses").
 *
 * Precise rather than complete: a finding needs strong evidence (e.g. an orphan field is a name that appears NOWHERE in
 * the producer's source), so unknown code gives a false negative, never a noisy blocker. Path templates are normalised
 * ({id}, :id, ${id}, <int:id>, [id]) and API prefixes come from the repository itself (include_router / app.use /
 * setGlobalPrefix / Blueprint prefixes on the producer side, the api-client base URL on the consumer side).
 */
import fs from "node:fs";
import path from "node:path";
import { db } from "../core/db.js";
import { safeJson, truncate } from "../core/util.js";
import * as G from "../git/git.js";

// ------------------------------------------------------------------ types

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "ANY";
export const MUTATING: ReadonlySet<HttpMethod> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export interface Route {
  method: HttpMethod;
  /** the full path as far as the code tells (router prefixes applied), params normalised to {} */
  path: string;
  file: string;
  line: number;
  endLine: number;
  handler?: string;
  framework: string;
  /** response fields read from the handler's model / literal (best effort); fieldsKnown=false when none was found */
  fields: string[];
  fieldsKnown: boolean;
}
export interface FieldExpect { name: string; optional: boolean }
export interface Call {
  method: HttpMethod;
  path: string;
  file: string;
  line: number;
  /** the response type the code expects (when typed) and its fields */
  typeName?: string;
  fields: FieldExpect[];
  raw: string;
}
export interface EventRef { name: string; file: string; line: number; via: string }
export interface Surface {
  dir: string;
  label: string;
  routes: Route[];
  /** API prefixes declared in the code (mounts / includes / global prefix / client base URLs) */
  prefixes: string[];
  calls: Call[];
  emits: EventRef[];
  listens: EventRef[];
  /** non-test source text by relative path (for "appears nowhere" checks); not stored */
  texts: Map<string, string>;
}
export type IssueKind = "no_route" | "method_mismatch" | "route_mismatch" | "orphan_field" | "orphan_event" | "semantic";
export type Severity = "blocker" | "major" | "minor";
export interface ContractIssue {
  kind: IssueKind;
  severity: Severity;
  /** one plain line, quoting the evidence */
  message: string;
  /** the route / field / event name concerned */
  name: string;
  producerRef?: string;
  consumerRef?: string;
  /** which side must change by default: "consumer" | "producer" (the caller may override it from the plans) */
  side: "consumer" | "producer";
  /** the exact fix, when a reviewer named one */
  fix?: string;
  evidence: string[];
}

// ------------------------------------------------------------------ files

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", ".next", ".nuxt", ".svelte-kit", "coverage", "venv", ".venv", "env", "__pycache__", ".mypy_cache", ".pytest_cache", ".tox", "site-packages", ".aiw-shots", ".turbo", ".cache", "vendor", "target", "storybook-static"]);
const SRC_EXT = /\.(py|ts|tsx|js|jsx|mjs|cjs|vue|svelte)$/i;
const MAX_FILES = 6000;
const MAX_BYTES = 400_000;

/** Test, fixture and story files: never producer or consumer evidence. */
export function isTestFile(rel: string): boolean {
  const f = rel.replace(/\\/g, "/");
  return /(^|\/)(tests?|__tests__|__mocks__|e2e|spec|specs|cypress|playwright|fixtures?|mocks?|stories|\.storybook)\//i.test(f)
    || /\.(test|spec|stories|e2e)\.[cm]?[jt]sx?$/i.test(f) || /(^|\/)(test_[^/]+|[^/]+_test|conftest)\.py$/i.test(f);
}

function listFiles(dir: string): string[] {
  let files: string[] = [];
  try {
    if (G.isGitRepo(dir)) {
      files = G.git(dir, ["ls-files", "--cached", "--others", "--exclude-standard"], { allowFail: true }).split(/\r?\n/).filter(Boolean);
    }
  } catch { files = []; }
  if (!files.length) {
    const walk = (d: string, rel: string, depth: number) => {
      if (depth > 12 || files.length > MAX_FILES) return;
      let ents: fs.Dirent[] = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walk(path.join(d, e.name), rel ? `${rel}/${e.name}` : e.name, depth + 1); }
        else files.push(rel ? `${rel}/${e.name}` : e.name);
      }
    };
    walk(dir, "", 0);
  }
  return files.map((f) => f.replace(/\\/g, "/"))
    .filter((f) => SRC_EXT.test(f) && !f.split("/").some((s) => SKIP_DIRS.has(s)) && !/\.d\.ts$|\.min\.js$/.test(f))
    .slice(0, MAX_FILES);
}

function readTexts(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rel of listFiles(dir)) {
    if (isTestFile(rel)) continue;
    try {
      const abs = path.join(dir, rel);
      const st = fs.statSync(abs);
      if (st.size > MAX_BYTES) continue;
      out.set(rel, fs.readFileSync(abs, "utf8"));
    } catch { /* unreadable */ }
  }
  return out;
}

const lineAt = (text: string, idx: number) => { let n = 1; for (let i = 0; i < idx && i < text.length; i++) if (text.charCodeAt(i) === 10) n++; return n; };
const linesOf = (text: string) => text.split(/\r?\n/);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ------------------------------------------------------------------ paths

/** One path template in one form: lower case, params as {}, no host / query / trailing slash. */
export function normPath(p: string): string {
  let s = String(p ?? "").trim();
  s = s.replace(/^https?:\/\/[^/]+/i, "").split(/[?#]/)[0];
  s = s.replace(/\$\{[^}]*\}/g, "{}")                          // template literal params
    .replace(/\(\?P<\w+>[^)]*\)/g, "{}")                         // django regex groups
    .replace(/<(?:[^:>]+:)?[^>]+>/g, "{}")                       // flask / django converters
    .replace(/\{[^}]*\}/g, "{}")                                 // fastapi / openapi params
    .replace(/\[\[?\.{0,3}[^\]]+\]\]?/g, "{}")                   // next.js [id] / [...slug]
    .replace(/(^|\/):[A-Za-z_]\w*\??/g, "$1{}");                 // express :id
  s = s.replace(/[\^$]/g, "").replace(/\/+/g, "/").replace(/\/$/, "");
  if (!s.startsWith("/")) s = `/${s}`;
  // a segment glued to a param ("v1{}", "{}.json") is a param as a whole
  return s.split("/").map((x) => (x.includes("{}") ? "{}" : x.toLowerCase())).join("/") || "/";
}
const segs = (p: string) => normPath(p).split("/").filter(Boolean);
const joinPath = (...ps: string[]) => normPath(ps.filter(Boolean).join("/"));

/** Prefix segments that are API plumbing everywhere (api, v1, rest…) – a call may carry them when the route does not. */
const GENERIC_PREFIX = /^(api|apis|v\d+(\.\d+)?|rest|backend|internal|public|service|services)$/i;

/**
 * Does a consumer path reach a producer route? Segment by segment from the end; {} matches any one segment on either
 * side. Extra leading segments on either side are allowed only when they are known API prefixes (from the code) or
 * generic ones (api, v1…).
 */
export function pathsMatch(callPath: string, routePath: string, prefixes: string[] = []): boolean {
  const c = segs(callPath), r = segs(routePath);
  const known = new Set(prefixes.flatMap((p) => segs(p)));
  const okExtra = (xs: string[]) => xs.every((x) => known.has(x) || GENERIC_PREFIX.test(x));
  const tail = (long: string[], short: string[]) => {
    if (long.length < short.length) return false;
    const off = long.length - short.length;
    for (let i = 0; i < short.length; i++) {
      const a = long[off + i], b = short[i];
      if (a !== b && a !== "{}" && b !== "{}") return false;
    }
    return okExtra(long.slice(0, off));
  };
  if (!c.length || !r.length) return c.length === r.length;
  return c.length >= r.length ? tail(c, r) : tail(r, c);
}

/** The resource a route works on: the path up to and including its first param (or all but the last segment). */
export function resourceOf(p: string): string {
  const s = segs(p).filter((x, i, a) => !(i < a.length - 1 && GENERIC_PREFIX.test(x) && a.slice(0, i).every((y) => GENERIC_PREFIX.test(y))));
  const k = s.indexOf("{}");
  const base = k >= 0 ? s.slice(0, k + 1) : s.length > 1 ? s.slice(0, -1) : s;
  return `/${base.join("/")}`;
}

const methodOk = (call: HttpMethod, route: HttpMethod) => call === route || route === "ANY" || call === "ANY";
const METHOD = (m: string): HttpMethod => { const u = m.toUpperCase(); return (["GET", "POST", "PUT", "PATCH", "DELETE"].includes(u) ? u : u === "ALL" || u === "ROUTE" || u === "API_ROUTE" ? "ANY" : "GET") as HttpMethod; };

// ------------------------------------------------------------------ python producers

interface PyModel { fields: string[]; bases: string[] }

function pyModels(texts: Map<string, string>): Map<string, PyModel> {
  const out = new Map<string, PyModel>();
  for (const [, text] of texts) {
    const ls = linesOf(text);
    for (let i = 0; i < ls.length; i++) {
      const m = /^(\s*)class\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*:/.exec(ls[i]);
      if (!m) continue;
      const ind = m[1].length;
      const fields: string[] = [];
      let member = -1;
      for (let j = i + 1; j < ls.length && j < i + 300; j++) {
        const l = ls[j];
        if (!l.trim() || /^\s*#/.test(l)) continue;
        const li = /^(\s*)/.exec(l)![1].length;
        if (li <= ind) break;
        if (member < 0) member = li;
        if (li !== member) continue;                          // only the class's own members, not method bodies
        const f = /^\s+([A-Za-z_]\w*)\s*:\s*\S/.exec(l);
        if (f && !/^(model_config|Config|Meta)$/.test(f[1]) && !f[1].startsWith("_")) fields.push(f[1]);
        // serializer / ORM style: name = serializers.CharField(...)
        const s = /^\s+([A-Za-z_]\w*)\s*=\s*(?:serializers|fields|models|db|sa|Column|mapped_column)\b[.\w]*\(/.exec(l);
        if (s) fields.push(s[1]);
        const meta = /^\s+fields\s*=\s*[[(]([^\])]*)[\])]/.exec(l);
        if (meta) fields.push(...[...meta[1].matchAll(/['"](\w+)['"]/g)].map((x) => x[1]));
      }
      // Meta.fields of a serializer sit one level deeper
      for (let j = i + 1; j < ls.length && j < i + 300; j++) {
        const l = ls[j];
        if (l.trim() && /^(\s*)/.exec(l)![1].length <= ind) break;
        const meta = /^\s+fields\s*=\s*[[(]([^\])]*)[\])]/.exec(l);
        if (meta) fields.push(...[...meta[1].matchAll(/['"](\w+)['"]/g)].map((x) => x[1]));
      }
      out.set(m[2], { fields: [...new Set(fields)], bases: (m[3] ?? "").split(",").map((x) => x.trim().split(/[.[]/).pop()!.trim()).filter(Boolean) });
    }
  }
  return out;
}

function modelFields(name: string | undefined, models: Map<string, { fields: string[]; bases: string[] }>, depth = 0): string[] | undefined {
  if (!name || depth > 3) return undefined;
  const m = models.get(name);
  if (!m) return undefined;
  const inherited = m.bases.flatMap((b) => modelFields(b, models, depth + 1) ?? []);
  return [...new Set([...m.fields, ...inherited])];
}

/** The model a type annotation names: List[Fact] / list[Fact] / Optional[Fact] / Page[Fact] → Fact (a known model first). */
function innerType(t: string | undefined, known: (n: string) => boolean): string | undefined {
  if (!t) return undefined;
  const names = [...t.matchAll(/[A-Z][A-Za-z0-9_]*/g)].map((m) => m[0]).filter((n) => !/^(List|Optional|Dict|Union|Sequence|Iterable|Annotated|Promise|Array|Record|Partial|Readonly|Response|JSONResponse|NextResponse|Any|None)$/.test(n));
  return names.find(known) ?? names[0];
}

/** Keys of a dict / object literal starting at `{` (top level only). */
function literalKeys(text: string, start: number): string[] {
  if (text[start] !== "{") return [];
  let depth = 0, end = start;
  for (let i = start; i < text.length && i < start + 4000; i++) {
    const ch = text[i];
    if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") { depth--; if (depth === 0) { end = i; break; } }
  }
  const body = text.slice(start + 1, end);
  const keys: string[] = [];
  let d = 0, seg = "";
  const flush = () => {
    const s = seg.trim();
    const m = /^(?:\.\.\.)?["']?([A-Za-z_$][\w$]*)["']?\s*(?::|$)/.exec(s);
    if (m && !s.startsWith("...")) keys.push(m[1]);
    seg = "";
  };
  for (const ch of body) {
    if (ch === "{" || ch === "[" || ch === "(") d++;
    if (ch === "}" || ch === "]" || ch === ")") d--;
    if (ch === "," && d === 0) flush(); else seg += ch;
  }
  flush();
  return keys;
}

interface PyRouter { prefix: string }
interface Include { file: string; target: string; prefix: string }

function pythonRoutes(texts: Map<string, string>, models: Map<string, PyModel>): { routes: Route[]; prefixes: string[] } {
  const routes: (Route & { routerVar?: string })[] = [];
  const routers = new Map<string, PyRouter>();          // `${file}#${var}` → own prefix
  const includes: Include[] = [];
  const imports = new Map<string, Map<string, string>>(); // file → alias → module path (dots)
  const prefixes = new Set<string>();
  for (const [file, text] of texts) {
    if (!file.endsWith(".py")) continue;
    const imp = new Map<string, string>();
    for (const m of text.matchAll(/^\s*from\s+([\w.]+)\s+import\s+\(?([^\n)]+)\)?/gm)) {
      for (const part of m[2].split(",")) {
        const [name, alias] = part.trim().split(/\s+as\s+/);
        if (!name) continue;
        imp.set((alias ?? name).trim(), `${m[1]}.${name.trim()}`);
      }
    }
    for (const m of text.matchAll(/^\s*import\s+([\w.]+)(?:\s+as\s+(\w+))?/gm)) imp.set(m[2] ?? m[1].split(".").pop()!, m[1]);
    imports.set(file, imp);
    for (const m of text.matchAll(/^\s*(\w+)\s*=\s*(?:\w+\.)?(APIRouter|Blueprint)\(([^)]*)\)/gm)) {
      const p = /(?:prefix|url_prefix)\s*=\s*["']([^"']*)["']/.exec(m[3])?.[1] ?? "";
      routers.set(`${file}#${m[1]}`, { prefix: p });
    }
    for (const m of text.matchAll(/\.(include_router|register_blueprint)\(\s*([\w.]+)\s*(?:,([^)]*))?\)/g)) {
      const p = /(?:prefix|url_prefix)\s*=\s*["']([^"']*)["']/.exec(m[3] ?? "")?.[1] ?? "";
      if (p) prefixes.add(p);
      includes.push({ file, target: m[2], prefix: p });
    }
    // Django urls: path("facts/<int:pk>/", view) and include("app.urls") prefixes
    for (const m of /urlpatterns/.test(text) ? text.matchAll(/(?<![\w.])(re_)?path\(\s*r?["']([^"']*)["']\s*,\s*([^\n]+)/g) : []) {
      if (/\binclude\(/.test(m[3])) { if (m[2]) prefixes.add(m[2]); continue; }
      const idx = m.index ?? 0;
      const ln = lineAt(text, idx);
      routes.push({ method: "ANY", path: normPath(m[2]), file, line: ln, endLine: ln, handler: /([\w.]+)/.exec(m[3])?.[1], framework: "django", fields: [], fieldsKnown: false });
    }
    // DRF: router.register(r"facts", FactViewSet) + @action(detail=True, methods=["post"]) def correct
    for (const m of text.matchAll(/\.register\(\s*r?["']([^"']+)["']\s*,\s*([\w.]+)/g)) {
      const cls = m[2].split(".").pop()!;
      const ln = lineAt(text, m.index ?? 0);
      routes.push({ method: "ANY", path: normPath(m[1]), file, line: ln, endLine: ln, handler: cls, framework: "drf", fields: [], fieldsKnown: false });
      routes.push({ method: "ANY", path: normPath(`${m[1]}/{}`), file, line: ln, endLine: ln, handler: cls, framework: "drf", fields: [], fieldsKnown: false });
      for (const [f2, t2] of texts) {
        const cm = new RegExp(`^(\\s*)class\\s+${esc(cls)}\\b[^\\n]*:`, "m").exec(t2);
        if (!cm) continue;
        const ls = linesOf(t2);
        const start = lineAt(t2, cm.index);
        for (let i = start; i < ls.length; i++) {
          if (i > start && /^\S/.test(ls[i]) && ls[i].trim()) break;
          const a = /@action\(([^)]*)\)/.exec(ls[i]);
          if (!a) continue;
          const fn = ls.slice(i + 1, i + 6).map((l) => /def\s+(\w+)/.exec(l)?.[1]).find(Boolean);
          if (!fn) continue;
          const urlPath = /url_path\s*=\s*["']([^"']+)["']/.exec(a[1])?.[1] ?? fn;
          const methods = [...(/methods\s*=\s*\[([^\]]*)\]/.exec(a[1])?.[1] ?? "'get'").matchAll(/["'](\w+)["']/g)].map((x) => METHOD(x[1]));
          const detail = /detail\s*=\s*True/.test(a[1]);
          for (const meth of methods) routes.push({ method: meth, path: normPath(`${m[1]}/${detail ? "{}/" : ""}${urlPath}`), file: f2, line: i + 1, endLine: endOfPyBlock(ls, i), handler: fn, framework: "drf", fields: [], fieldsKnown: false });
        }
      }
    }
    // FastAPI / Flask decorators
    const ls = linesOf(text);
    for (let i = 0; i < ls.length; i++) {
      const m = /^(\s*)@\s*([A-Za-z_][\w.]*)\.(get|post|put|patch|delete|api_route|route)\(\s*(?:path\s*=\s*)?[rbuf]?(["'])(.*?)\4(.*)$/.exec(ls[i]);
      if (!m) continue;
      let deco = m[6];
      for (let j = i + 1; j < ls.length && j < i + 8 && !/\)\s*$/.test(deco.trim()); j++) deco += ` ${ls[j].trim()}`;
      const recv = m[2].split(".").pop()!;
      let methods: HttpMethod[] = [];
      if (m[3] === "route" || m[3] === "api_route") {
        methods = [...(/methods\s*=\s*[[(]([^\])]*)[\])]/.exec(deco)?.[1] ?? "").matchAll(/["'](\w+)["']/g)].map((x) => METHOD(x[1]));
        if (!methods.length) methods = ["GET"];
      } else methods = [METHOD(m[3])];
      // the function: the first def after the decorators
      let defLine = -1;
      for (let j = i + 1; j < ls.length && j < i + 30; j++) if (/^\s*(async\s+)?def\s+\w+/.test(ls[j])) { defLine = j; break; }
      const def = defLine >= 0 ? /^\s*(?:async\s+)?def\s+(\w+)\s*\(/.exec(ls[defLine]) : null;
      let sig = defLine >= 0 ? ls[defLine] : "";
      for (let j = defLine + 1; defLine >= 0 && j < ls.length && j < defLine + 12 && !/:\s*(#.*)?$/.test(sig.trim()); j++) sig += ` ${ls[j].trim()}`;
      const end = defLine >= 0 ? endOfPyBlock(ls, defLine) : i + 1;
      const respModel = /response_model\s*=\s*([\w.[\], ]+?)(?:[,)]|$)/.exec(deco)?.[1] ?? /->\s*([^:]+):\s*(#.*)?$/.exec(sig)?.[1];
      const model = innerType(respModel, (n) => models.has(n));
      let fields = modelFields(model, models);
      if (!fields) {
        const body = ls.slice(defLine + 1, end).join("\n");
        const ret = /return\s+(?:JSONResponse\(\s*(?:content\s*=\s*)?)?(\{)/.exec(body);
        if (ret) fields = literalKeys(body, (ret.index ?? 0) + ret[0].length - 1);
      }
      for (const meth of methods) {
        routes.push({ method: meth, path: normPath(m[5]), file, line: i + 1, endLine: end, handler: def?.[1], framework: m[3] === "route" ? "flask" : "fastapi", fields: fields ?? [], fieldsKnown: !!fields?.length, routerVar: recv });
      }
    }
  }
  // apply router prefixes and the include / register chains (best effort, depth 4)
  const modOf = (file: string) => file.replace(/\.py$/, "").replace(/\/__init__$/, "").replace(/\//g, ".");
  const includedBy = (file: string, v: string): Include | undefined => includes.find((inc) => {
    const imp = imports.get(inc.file) ?? new Map();
    const [head, ...rest] = inc.target.split(".");
    let mod: string | undefined, varName: string;
    if (rest.length) { mod = imp.get(head) ?? head; varName = rest[rest.length - 1]; }
    else {
      const full = imp.get(head);
      if (full) { const ps = full.split("."); varName = ps.pop()!; mod = ps.join("."); } else { varName = head; mod = modOf(inc.file); }
    }
    if (varName !== v) return false;
    const m = modOf(file);
    const want = (mod ?? "").replace(/^\.+/, "");
    return !!want && (m === want || m.endsWith(`.${want}`) || m.split(".").pop() === want.split(".").pop());
  });
  for (const r of routes) {
    if (!r.routerVar) continue;
    let pre = routers.get(`${r.file}#${r.routerVar}`)?.prefix ?? "";
    let file = r.file, v = r.routerVar;
    for (let d = 0; d < 4; d++) {
      const inc = includedBy(file, v);
      if (!inc) break;
      pre = joinPath(inc.prefix, pre);
      // the includer's own router: the variable in front of .include_router(<target>) in that file
      const own = new RegExp(`(\\w+)\\.(?:include_router|register_blueprint)\\(\\s*${esc(inc.target)}\\b`).exec(texts.get(inc.file) ?? "")?.[1];
      if (!own) break;
      file = inc.file; v = own;
      pre = joinPath(routers.get(`${file}#${v}`)?.prefix ?? "", pre);
    }
    r.path = joinPath(pre, r.path);
    delete r.routerVar;
  }
  return { routes, prefixes: [...prefixes] };
}

/** The last line of a python block that starts at `start` (its def / decorator line). */
function endOfPyBlock(ls: string[], start: number): number {
  const ind = /^(\s*)/.exec(ls[start])![1].length;
  let last = start + 1;
  for (let j = start + 1; j < ls.length; j++) {
    const l = ls[j];
    if (!l.trim()) continue;
    const li = /^(\s*)/.exec(l)![1].length;
    if (li <= ind && !/^\s*[)\]}]/.test(l)) break;
    last = j + 1;
  }
  return last;
}

// ------------------------------------------------------------------ javascript / typescript producers

interface TsType { fields: FieldExpect[]; bases: string[] }

/** interface X { a: T; b?: U } and type X = { ... } (top-level members only), across the repository. */
function tsTypes(texts: Map<string, string>): Map<string, TsType> {
  const out = new Map<string, TsType>();
  for (const [file, text] of texts) {
    if (!/\.(ts|tsx|vue|svelte)$/.test(file)) continue;
    for (const m of text.matchAll(/\b(?:interface\s+([A-Z]\w*)(?:<[^>{]*>)?\s*(?:extends\s+([^{]+))?|type\s+([A-Z]\w*)(?:<[^>=]*>)?\s*=\s*(?:([A-Z][\w.<>, ]*)\s*&\s*)?)\{/g)) {
      const name = m[1] ?? m[3];
      const open = (m.index ?? 0) + m[0].length - 1;
      let depth = 0, end = open;
      for (let i = open; i < text.length && i < open + 20_000; i++) {
        if (text[i] === "{") depth++;
        else if (text[i] === "}") { depth--; if (depth === 0) { end = i; break; } }
      }
      const body = text.slice(open + 1, end);
      const fields: FieldExpect[] = [];
      let d = 0, cur = "";
      for (const ch of body) {
        if (ch === "{" || ch === "(" || ch === "[" || ch === "<") d++;
        if (ch === "}" || ch === ")" || ch === "]" || ch === ">") d--;
        if ((ch === ";" || ch === "\n" || ch === ",") && d === 0) {
          const f = /^\s*(?:readonly\s+)?["']?([A-Za-z_$][\w$]*)["']?\s*(\?)?\s*:/.exec(cur);
          if (f) fields.push({ name: f[1], optional: !!f[2] });
          cur = "";
        } else cur += ch;
      }
      const f = /^\s*(?:readonly\s+)?["']?([A-Za-z_$][\w$]*)["']?\s*(\?)?\s*:/.exec(cur);
      if (f) fields.push({ name: f[1], optional: !!f[2] });
      const bases = `${m[2] ?? ""},${m[4] ?? ""}`.split(/[,&]/).map((x) => x.trim().split("<")[0].trim()).filter((x) => /^[A-Z]/.test(x));
      if (!out.has(name)) out.set(name, { fields, bases });
    }
  }
  return out;
}

function typeFields(name: string | undefined, types: Map<string, TsType>, depth = 0): FieldExpect[] | undefined {
  if (!name || depth > 3) return undefined;
  const t = types.get(name);
  if (!t) return undefined;
  const all = [...t.fields, ...t.bases.flatMap((b) => typeFields(b, types, depth + 1) ?? [])];
  const seen = new Set<string>();
  return all.filter((f) => (seen.has(f.name) ? false : (seen.add(f.name), true)));
}

const SERVER_PKG = /["'](express|fastify|koa|@koa\/router|koa-router|hono|restify|@nestjs\/core)["']/;

function jsRoutes(texts: Map<string, string>, types: Map<string, TsType>, serverRepo: boolean): { routes: Route[]; prefixes: string[] } {
  const routes: Route[] = [];
  const prefixes = new Set<string>();
  const mounts: { file: string; prefix: string; ident: string }[] = [];
  for (const [file, text] of texts) {
    if (!/\.(ts|js|mjs|cjs|tsx|jsx)$/.test(file)) continue;
    const ls = linesOf(text);
    // Next.js app router: app/**/route.ts
    const app = /(?:^|\/)app\/(.*\/)?route\.(?:ts|js|mjs|tsx|jsx)$/.exec(file);
    if (app) {
      const p = normPath((app[1] ?? "").split("/").filter((s) => s && !/^\(.*\)$/.test(s) && !s.startsWith("@")).join("/"));
      for (const m of text.matchAll(/export\s+(?:async\s+)?(?:function\s+|const\s+)(GET|POST|PUT|PATCH|DELETE)\b/g)) routes.push(jsRoute(text, ls, file, m.index ?? 0, METHOD(m[1]), p, "next", types));
      for (const m of text.matchAll(/export\s*\{([^}]*)\}/g)) for (const x of m[1].matchAll(/\bas\s+(GET|POST|PUT|PATCH|DELETE)\b/g)) routes.push(jsRoute(text, ls, file, m.index ?? 0, METHOD(x[1]), p, "next", types));
      continue;
    }
    // Next.js pages router: pages/api/**
    const pages = /(?:^|\/)pages\/(api\/.*)\.(?:ts|js|tsx|jsx)$/.exec(file);
    if (pages) {
      const p = normPath(pages[1].replace(/\/index$/, ""));
      const meths = [...new Set([...text.matchAll(/method\s*===?\s*["'](GET|POST|PUT|PATCH|DELETE)["']/g)].map((m) => m[1]))];
      for (const mm of meths.length ? meths : ["ANY"]) routes.push(jsRoute(text, ls, file, 0, mm as HttpMethod, p, "next", types));
      continue;
    }
    // Nest controllers
    const ctrl = /@Controller\(\s*(?:["'`]([^"'`]*)["'`]|\{[^}]*path\s*:\s*["'`]([^"'`]*)["'`][^}]*\})?\s*\)/.exec(text);
    if (ctrl) {
      const base = ctrl[1] ?? ctrl[2] ?? "";
      for (const m of text.matchAll(/@(Get|Post|Put|Patch|Delete|All)\(\s*(?:["'`]([^"'`]*)["'`])?\s*\)/g)) routes.push(jsRoute(text, ls, file, m.index ?? 0, METHOD(m[1]), joinPath(base, m[2] ?? ""), "nest", types));
    }
    for (const m of text.matchAll(/\.setGlobalPrefix\(\s*["'`]([^"'`]+)["'`]/g)) prefixes.add(m[1]);
    // Express-style routers: receivers made by express() / Router() / fastify() / new Hono() in this file
    const recv = new Set<string>();
    for (const m of text.matchAll(/(?:const|let|var)\s+(\w+)\s*(?::[^=]+)?=\s*(?:new\s+)?(?:express(?:\.Router)?|Router|fastify|Fastify|Hono|Koa|KoaRouter|createRouter)\s*\(/g)) recv.add(m[1]);
    const serverFile = serverRepo || SERVER_PKG.test(text);
    for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)\.(get|post|put|patch|delete|all)\(\s*(["'`])(\/[^"'`]*)\3\s*,\s*([^\n]{0,120})/g)) {
      const known = recv.has(m[1]);
      // a server repository's app/router call whose next argument is a handler (req, res) / a function / middleware
      const handlerish = /^(async\s*)?(\(|function\b|[A-Za-z_$][\w$.]*\s*[,)])/.test(m[5]) && /(req|request|ctx|c\b|res|reply|next)\b|^[A-Za-z_$][\w$.]*\s*[,)]/.test(m[5]);
      if (!known && !(serverFile && /^(app|router|server|api|r|routes|\w+Router|\w+Routes)$/.test(m[1]) && handlerish)) continue;
      routes.push(jsRoute(text, ls, file, m.index ?? 0, METHOD(m[2]), normPath(m[4]), "express", types));
    }
    for (const m of text.matchAll(/\.(?:use|register|route)\(\s*["'`](\/[^"'`]*)["'`]\s*,\s*(?:[\w$.]+\s*,\s*)*([A-Za-z_$][\w$]*)\s*\)/g)) mounts.push({ file, prefix: m[1], ident: m[2] });
  }
  // mount prefixes: app.use("/api/facts", factsRouter) with `import factsRouter from "./routes/facts"`
  for (const mo of mounts) {
    prefixes.add(mo.prefix);
    const text = texts.get(mo.file) ?? "";
    const from = new RegExp(`import\\s+(?:\\{[^}]*\\b${esc(mo.ident)}\\b[^}]*\\}|${esc(mo.ident)})\\s+from\\s+["']([^"']+)["']|${esc(mo.ident)}\\s*=\\s*require\\(\\s*["']([^"']+)["']`).exec(text);
    const spec = from?.[1] ?? from?.[2];
    if (!spec || !spec.startsWith(".")) continue;
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(mo.file), spec)).replace(/\.(ts|js|mjs|cjs)$/, "");
    for (const r of routes) {
      const f = r.file.replace(/\.(ts|js|mjs|cjs)$/, "");
      if (r.framework === "express" && (f === target || f === `${target}/index`)) r.path = joinPath(mo.prefix, r.path);
    }
  }
  return { routes, prefixes: [...prefixes] };
}

/** One JS/TS route: its handler range (to the next route in the file) and its response fields (object literal or type). */
function jsRoute(text: string, ls: string[], file: string, idx: number, method: HttpMethod, p: string, framework: string, types: Map<string, TsType>): Route {
  const line = lineAt(text, idx);
  let end = ls.length;
  for (let j = line; j < ls.length; j++) {
    if (/^\s*(?:@(?:Get|Post|Put|Patch|Delete|All)\(|export\s+(?:async\s+)?(?:function|const)\s+(?:GET|POST|PUT|PATCH|DELETE)\b|\w+\.(?:get|post|put|patch|delete|all)\(\s*["'`]\/)/.test(ls[j])) { end = j; break; }
  }
  const body = ls.slice(line - 1, end).join("\n");
  let fields: string[] | undefined;
  const lit = /(?:\.json|Response\.json|\.send)\(\s*(\{)/.exec(body) ?? /return\s+(\{)/.exec(body);
  if (lit) fields = literalKeys(body, (lit.index ?? 0) + lit[0].length - 1);
  if (!fields?.length) {
    const t = /Promise<\s*([A-Z]\w*)/.exec(body)?.[1] ?? /\):\s*([A-Z]\w*)\s*\{/.exec(body)?.[1] ?? /\.json\(\s*\w+\s+as\s+([A-Z]\w*)/.exec(body)?.[1];
    fields = typeFields(t, types)?.map((f) => f.name);
  }
  const handler = /(?:function\s+|const\s+|async\s+)(\w+)/.exec(ls[line - 1] ?? "")?.[1] ?? /,\s*([A-Za-z_$][\w$.]*)\s*\)/.exec(ls[line - 1] ?? "")?.[1];
  return { method, path: normPath(p), file, line, endLine: end, handler, framework, fields: fields ?? [], fieldsKnown: !!fields?.length };
}

// ------------------------------------------------------------------ consumers

const NOT_A_CLIENT = /^(router|navigate|redirect|push|replace|prefetch|href|Link|goto|open|location|history|startsWith|endsWith|includes|match|test|replaceAll|split|indexOf|join|resolve|require|import|path|url|URL|use|on|off|emit|query|mock|route|page|describe|it|expect|vi|jest|t|i18n|translate|format)$/;

/** The API base path a frontend puts in front of every call: axios.create({ baseURL }), API_URL constants, env defaults. */
function clientBases(texts: Map<string, string>): { bases: string[]; consts: Map<string, string> } {
  const bases = new Set<string>();
  const consts = new Map<string, string>();
  for (const [, text] of texts) {
    for (const m of text.matchAll(/baseURL\s*:\s*(?:[^,}\n]*?(?:\?\?|\|\|)\s*)?["'`]([^"'`]*)["'`]/g)) bases.add(m[1]);
    for (const m of text.matchAll(/(?:const|let|var|export const)\s+([A-Z_][A-Z0-9_]*|\w*(?:Base|BASE|Url|URL|Api|API)\w*)\s*(?::\s*string)?\s*=\s*(?:[^;\n]*?(?:\?\?|\|\|)\s*)?["'`]([^"'`$]*)["'`]/g)) {
      consts.set(m[1], m[2]);
      if (/^(https?:\/\/|\/)/.test(m[2]) && /(api|base|url|host|origin|backend|server)/i.test(m[1])) bases.add(m[2]);
    }
  }
  return { bases: [...bases].map((b) => normPath(b)).filter((b) => b !== "/"), consts };
}

/** The repository's own fetch wrappers: functions whose body calls fetch / axios with their first parameter in the URL. */
function wrapperNames(texts: Map<string, string>): Set<string> {
  const out = new Set<string>();
  for (const [, text] of texts) {
    for (const m of text.matchAll(/(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*(?:<[^>]*>)?\s*\(\s*(\w+)|(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?(?:<[^>]*>)?\s*\(\s*(\w+)/g)) {
      const name = m[1] ?? m[3], param = m[2] ?? m[4];
      const body = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 1500);
      if (new RegExp(`\\b(?:fetch|axios|ky|\\$fetch|ofetch|request)\\s*(?:\\.\\w+)?\\s*\\(\\s*(?:\`[^\`]*\\$\\{\\s*${esc(param)}\\s*\\}|[\\w.]*\\s*\\+\\s*${esc(param)}\\b|${esc(param)}\\b|new URL\\(\\s*${esc(param)})`).test(body)) out.add(name);
    }
  }
  return out;
}

/** The first argument of a call starting at `i` (just after "("): a string / template / concatenation, as a path. */
function urlArg(text: string, i: number, consts: Map<string, string>): { path: string; end: number } | undefined {
  let j = i;
  while (/\s/.test(text[j] ?? "")) j++;
  let out = "";
  let first = true;
  for (let guard = 0; guard < 12; guard++) {
    const ch = text[j];
    if (ch === "'" || ch === '"') {
      const e = text.indexOf(ch, j + 1);
      if (e < 0) return undefined;
      out += text.slice(j + 1, e); j = e + 1;
    } else if (ch === "`") {
      let k = j + 1, depth = 0, s = "";
      for (; k < text.length && k < j + 2000; k++) {
        if (text[k] === "\\") { s += text[k + 1] ?? ""; k++; continue; }
        if (text[k] === "$" && text[k + 1] === "{") { depth++; s += "${"; k++; continue; }
        if (text[k] === "}" && depth > 0) { depth--; s += "}"; continue; }
        if (text[k] === "`" && depth === 0) break;
        s += text[k];
      }
      // a leading ${BASE} is the API base: resolve a known constant, else drop it
      s = s.replace(/^\$\{\s*([\w.]+)\s*\}/, (_m, id) => { const v = consts.get(String(id).split(".").pop()!); return v !== undefined && !/^https?:/i.test(v) ? v : v ? normPath(v) : ""; });
      out += s; j = k + 1;
    } else if (/[A-Za-z_$]/.test(ch ?? "")) {
      const id = /^[A-Za-z_$][\w$.]*(\([^)]*\))?/.exec(text.slice(j))?.[0] ?? "";
      if (!id) return undefined;
      const v = consts.get(id.split(".").pop()!);
      if (first && v !== undefined) out += /^https?:/i.test(v) ? normPath(v) : v;
      else if (first) return undefined;                       // a URL held in a variable: unknown
      else out += "${x}";
      j += id.length;
    } else return undefined;
    first = false;
    while (/\s/.test(text[j] ?? "")) j++;
    if (text[j] !== "+") break;
    j++;
    while (/\s/.test(text[j] ?? "")) j++;
  }
  if (!out) return undefined;
  const p = out.replace(/^https?:\/\/[^/]+/i, "");
  if (!/^(\/|\$\{)/.test(p) && !/^https?:/i.test(out)) {
    if (!/^[\w-]+\//.test(p)) return undefined;               // not path-like (a key, a label)
  }
  if (/^https?:/i.test(out) && !/localhost|127\.0\.0\.1|\$\{/.test(out)) return undefined;   // a third-party host
  return { path: normPath(p), end: j };
}

/**
 * The method an options object names right after the URL: { method: "PATCH" }. "ANY" when the options are a variable
 * or set the method from a variable (it could be anything); undefined when nothing is said (a plain GET).
 */
function methodAfter(text: string, j: number): HttpMethod | undefined {
  const t = text.slice(j, j + 1200);
  const lead = /^\s*,\s*/.exec(t);
  if (!lead) return undefined;
  const k = lead[0].length;
  if (t[k] !== "{") return /^[A-Za-z_$]/.test(t[k] ?? "") ? "ANY" : undefined;
  let d = 0, e = k;
  for (let i = k; i < t.length; i++) {
    if (t[i] === "{") d++;
    else if (t[i] === "}") { d--; if (d === 0) { e = i; break; } }
  }
  const obj = t.slice(k, e + 1);
  const lit = /\bmethod\s*:\s*["'`](\w+)["'`]/.exec(obj);
  if (lit) return METHOD(lit[1]);
  if (/\bmethod\b|\.\.\./.test(obj)) return "ANY";
  return undefined;
}

export function consumerCallsIn(texts: Map<string, string>, types: Map<string, TsType>): { calls: Call[]; bases: string[] } {
  const { bases, consts } = clientBases(texts);
  const wrappers = wrapperNames(texts);
  const calls: Call[] = [];
  for (const [file, text] of texts) {
    if (!/\.(ts|tsx|js|jsx|mjs|vue|svelte)$/.test(file)) continue;
    /** method undefined: taken from the options object (fetch-style); else the client method named it */
    const add = (method: HttpMethod | undefined, at: number, argAt: number, raw: string, generic?: string) => {
      const u = urlArg(text, argAt, consts);
      // a path with no literal segment of its own (e.g. a wrapper's `${BASE}${path}`) names no route
      if (!u || !segs(u.path).some((x) => x !== "{}" && !GENERIC_PREFIX.test(x))) return;
      const m = method ?? methodAfter(text, u.end) ?? "GET";
      const line = lineAt(text, at);
      const typeName = generic ?? expectedType(text, at, u.end);
      const destr = destructured(text, at);
      const fields = destr ?? typeFields(typeName, types) ?? [];
      calls.push({ method: m, path: u.path, file, line, typeName, fields, raw: truncate(raw.trim(), 160) });
    };
    // fetch(url, { method }) / $fetch / ofetch / ky(url)
    for (const m of text.matchAll(/(?<![\w.$])(fetch|\$fetch|ofetch|ky|request|apiFetch|apiRequest)\s*(?:<\s*([A-Z][\w.]*)(?:\[\])?\s*>)?\s*\(/g)) {
      add(undefined, m.index ?? 0, (m.index ?? 0) + m[0].length, lineText(text, m.index ?? 0), m[2]);
    }
    // client.METHOD(url) – axios, ky, the repository's api object
    for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)\.(get|post|put|patch|delete)\s*(?:<\s*([A-Z][\w.]*)(?:\[\])?\s*>)?\s*\(/g)) {
      if (NOT_A_CLIENT.test(m[1]) || /^(map|params|searchParams|headers|cookies|formData|cache|store|storage|localStorage|sessionStorage|Map|Reflect|object|obj|data|res|response|req|request|app|server|r)$/.test(m[1])) continue;
      add(METHOD(m[2]), m.index ?? 0, (m.index ?? 0) + m[0].length, lineText(text, m.index ?? 0), m[3]);
    }
    // request("PATCH", url) style helpers
    for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)\s*(?:<\s*([A-Z][\w.]*)(?:\[\])?\s*>)?\s*\(\s*["'](GET|POST|PUT|PATCH|DELETE)["']\s*,\s*/g)) {
      add(METHOD(m[3]), m.index ?? 0, (m.index ?? 0) + m[0].length, lineText(text, m.index ?? 0), m[2]);
    }
    // the repository's own wrappers: apiFetch(path, { method })
    for (const w of wrappers) {
      if (/^(fetch|request|apiFetch|apiRequest)$/.test(w)) continue;
      for (const m of text.matchAll(new RegExp(`(?<![\\w.$])${esc(w)}\\s*(?:<\\s*([A-Z][\\w.]*)(?:\\[\\])?\\s*>)?\\s*\\(`, "g"))) {
        const before = text.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0);
        if (/(function|const|let|var)\s+$/.test(before)) continue;   // its own definition
        add(undefined, m.index ?? 0, (m.index ?? 0) + m[0].length, lineText(text, m.index ?? 0), m[1]);
      }
    }
  }
  // the same call found by two patterns: keep one
  const seen = new Set<string>();
  return { calls: calls.filter((c) => { const k = `${c.file}:${c.line}:${c.method}:${c.path}`; return seen.has(k) ? false : (seen.add(k), true); }), bases };
}

const lineText = (text: string, idx: number) => { const s = text.lastIndexOf("\n", idx) + 1; const e = text.indexOf("\n", idx); return text.slice(s, e < 0 ? undefined : e); };

/** The type a call's result is expected to have: `as T`, `const x: T =`, or the enclosing function's Promise<T>. */
function expectedType(text: string, at: number, end: number): string | undefined {
  const stmt = text.slice(end, end + 300).split(/;|\n\s*\n/)[0];
  const asT = /\bas\s+(?:Promise<\s*)?([A-Z]\w*)/.exec(stmt)?.[1];
  if (asT) return asT;
  const ln = lineText(text, at);
  const decl = /(?:const|let|var)\s+\w+\s*:\s*([A-Z]\w*)/.exec(ln)?.[1];
  if (decl) return decl;
  const before = text.slice(Math.max(0, at - 900), at);
  const headers = [...before.matchAll(/\)\s*:\s*Promise<\s*([A-Z]\w*)(?:\[\])?\s*>\s*(?:=>\s*)?\{?/g)];
  const last = headers.at(-1);
  if (last && !/\n\s*\}\s*\n/.test(before.slice((last.index ?? 0)))) return last[1];
  return undefined;
}

/** `const { a, b } = await …call…` on the call's own line → the fields it reads. */
function destructured(text: string, at: number): FieldExpect[] | undefined {
  const ln = lineText(text, at);
  const m = /(?:const|let|var)\s*\{([^}=]+)\}\s*(?::[^=]+)?=\s*await\b/.exec(ln);
  if (!m) return undefined;
  const names = m[1].split(",").map((x) => x.trim().split(/[:=\s]/)[0]).filter((x) => /^[A-Za-z_$][\w$]*$/.test(x));
  return names.length ? names.map((name) => ({ name, optional: false })) : undefined;
}

// ------------------------------------------------------------------ events

/** DOM, socket and router events that are never a backend's business. */
const STANDARD_EVENTS = new Set(["connect_error", "connect_timeout", "reconnect_attempt", "reconnect_error", "reconnect_failed", "DOMContentLoaded", "routeChangeStart", "routeChangeComplete", "routeChangeError", "beforeHistoryChange", "hashChangeStart", "hashChangeComplete", "postgres_changes", "system", "presence", "broadcast", "readystatechange", "visibilitychange", "beforeunload", "animationend", "transitionend", "pointerdown", "pointerup", "pointermove", "keydown", "keyup", "mouseenter", "mouseleave", "touchstart", "touchend"]);

/** A name that looks like an application event (fact.updated, fact_updated, fact:updated, factUpdated) – not click / open. */
export function isEventName(n: string): boolean {
  if (!n || n.length < 4 || n.length > 80 || STANDARD_EVENTS.has(n)) return false;
  if (/^(aria|data|on)[-A-Z]/.test(n) || /^[A-Z0-9_]+$/.test(n)) return false;   // attributes, handlers, CONSTANT action types
  return /^[A-Za-z][\w]*([.:_-][A-Za-z0-9]+)+$/.test(n) || /^[a-z]+[A-Z][A-Za-z0-9]*$/.test(n);
}

function eventRefs(texts: Map<string, string>): { emits: EventRef[]; listens: EventRef[] } {
  const emits: EventRef[] = [], listens: EventRef[] = [];
  for (const [file, text] of texts) {
    const push = (arr: EventRef[], name: string, idx: number, via: string) => { if (isEventName(name)) arr.push({ name, file, line: lineAt(text, idx), via }); };
    for (const m of text.matchAll(/\b(emit|publish|send_event|sendEvent|emitEvent|publishEvent|broadcast|trigger|dispatchEvent|notify_clients|push_event)\s*\(\s*(?:new\s+CustomEvent\(\s*)?(?:f|r)?(["'`])([^"'`\s{}]+)\2/g)) push(emits, m[3], m.index ?? 0, m[1]);
    for (const m of text.matchAll(/["']?(?:type|event|event_type|eventType|event_name|eventName|kind)["']?\s*[:=]\s*(["'`])([^"'`\s{}]+)\1/g)) push(emits, m[2], m.index ?? 0, "payload");
    for (const m of text.matchAll(/["'`]event:\s*([\w.:-]+)/g)) push(emits, m[1], m.index ?? 0, "sse");
    for (const m of text.matchAll(/\.(on|once|addEventListener|subscribe|addListener|listen|bind)\(\s*(["'`])([^"'`\s]+)\2/g)) push(listens, m[3], m.index ?? 0, m[1]);
    for (const m of text.matchAll(/\buse\w*(?:Event|Subscription|Channel|Socket|Realtime|Stream|Message)\w*\(\s*(["'`])([^"'`\s]+)\1/g)) push(listens, m[2], m.index ?? 0, "hook");
    if (/WebSocket|EventSource|onmessage|socket\.|\.subscribe\(|io\(/.test(text)) {
      for (const m of text.matchAll(/(?:\.(?:type|event|event_type|eventType|kind)\s*===?\s*|case\s+)(["'`])([^"'`\s]+)\1/g)) push(listens, m[2], m.index ?? 0, "message-type");
    }
  }
  return { emits, listens };
}

// ------------------------------------------------------------------ the surfaces

/** Everything one repository declares and calls. diffFiles is accepted for symmetry with the plan (routes are always full). */
export function scanRepo(dir: string, label = path.basename(dir)): Surface {
  const texts = readTexts(dir);
  let serverRepo = false;
  try { serverRepo = SERVER_PKG.test(fs.readFileSync(path.join(dir, "package.json"), "utf8")); } catch { /* not a node repo */ }
  const models = pyModels(texts);
  const types = tsTypes(texts);
  const py = pythonRoutes(texts, models);
  const js = jsRoutes(texts, types, serverRepo);
  const c = consumerCallsIn(texts, types);
  const ev = eventRefs(texts);
  // a route file's own calls are not consumer calls (a server calling another service is out of scope here)
  const routeFiles = new Set([...py.routes, ...js.routes].map((r) => r.file));
  return {
    dir, label,
    routes: [...py.routes, ...js.routes],
    prefixes: [...new Set([...py.prefixes, ...js.prefixes, ...c.bases])],
    calls: c.calls.filter((x) => !routeFiles.has(x.file)),
    emits: ev.emits, listens: ev.listens, texts,
  };
}

/** The routes a repository declares (producer side). */
export function producerSurface(dir: string, label?: string): Surface { return scanRepo(dir, label); }
/** The calls a repository makes (consumer side). Same scan – a full-stack repository is both. */
export function consumerCalls(dir: string, label?: string): Surface { return scanRepo(dir, label); }

// ------------------------------------------------------------------ what a diff changed

/** New-side line ranges per file from `git diff -U0 base...HEAD`. */
export function diffHunks(dir: string, baseSha: string): Map<string, [number, number][]> {
  const out = new Map<string, [number, number][]>();
  let cur = "";
  let text = "";
  try { text = G.git(dir, ["diff", "-U0", "--no-color", `${baseSha}...HEAD`], { allowFail: true }); } catch { return out; }
  for (const l of text.split(/\r?\n/)) {
    const f = /^\+\+\+ b\/(.+)$/.exec(l);
    if (f) { cur = f[1]; continue; }
    if (/^\+\+\+ \/dev\/null/.test(l)) { cur = ""; continue; }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (h && cur) {
      const start = Number(h[1]), n = h[2] === undefined ? 1 : Number(h[2]);
      if (n === 0) continue;                                  // a pure deletion: no new lines
      out.set(cur, [...(out.get(cur) ?? []), [start, start + n - 1]]);
    }
  }
  return out;
}

const COMMON_FN = /^(get|set|put|post|patch|delete|update|save|create|list|run|main|init|__init__|handler|handle|render|index|show|default|call|apply|execute|process|validate|fetch|load|read|write|send|parse|build|make|new|setup|teardown|configure)$/;

/**
 * The routes a diff changed: the handler's own lines changed, or the handler calls a function whose body the diff
 * changed (one hop – new logic in a service function still lands on the routes that call it).
 */
export function changedRoutes(s: Surface, hunks: Map<string, [number, number][]>): Route[] {
  const touches = (file: string, a: number, b: number) => (hunks.get(file) ?? []).some(([x, y]) => x <= b && y >= a);
  const changedFns = new Set<string>();
  for (const [file, ranges] of hunks) {
    const text = s.texts.get(file);
    if (!text || !ranges.length) continue;
    const ls = linesOf(text);
    const defs: { name: string; line: number }[] = [];
    ls.forEach((l, i) => {
      const m = /^\s*(?:async\s+)?def\s+(\w+)/.exec(l) ?? /^\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)/.exec(l)
        ?? /^\s*(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>/.exec(l) ?? /^\s+(?:public\s+|private\s+|protected\s+)?(?:async\s+)?(\w+)\s*\([^)]*\)\s*(?::[^{]+)?\{\s*$/.exec(l);
      if (m && !/^(if|for|while|switch|catch|return)$/.test(m[1])) defs.push({ name: m[1], line: i + 1 });
    });
    defs.forEach((d, k) => {
      const end = (defs[k + 1]?.line ?? ls.length + 1) - 1;
      if (touches(file, d.line, end) && d.name.length >= 4 && !COMMON_FN.test(d.name)) changedFns.add(d.name);
    });
  }
  return s.routes.filter((r) => {
    if (touches(r.file, r.line, r.endLine)) return true;
    const body = linesOf(s.texts.get(r.file) ?? "").slice(r.line - 1, r.endLine).join("\n");
    return [...changedFns].some((fn) => fn !== r.handler && new RegExp(`(?:^|[^\\w])${esc(fn)}\\s*\\(`).test(body));
  });
}

// ------------------------------------------------------------------ compare

const ref = (s: Surface, file: string, line: number) => `${s.label}:${file}:${line}`;
const snake = (n: string) => n.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
const camel = (n: string) => n.replace(/_([a-z0-9])/g, (_m, c) => c.toUpperCase());

/** Does a name appear anywhere in this repository's (non-test) source, in any of its spellings? */
export function mentions(s: Surface, name: string): boolean {
  const forms = [...new Set([name, snake(name), camel(name)])].map(esc);
  const re = new RegExp(`(?:^|[^\\w$])(?:${forms.join("|")})(?![\\w$])`);
  for (const [, t] of s.texts) if (re.test(t)) return true;
  return false;
}

/** Is an event name (or a template that could build it: "{x}.updated") anywhere in the producer as a string? */
function eventProduced(s: Surface, name: string): boolean {
  const lit = new RegExp(`["'\`]${esc(name)}["'\`]|event:\\s*${esc(name)}\\b`);
  const sep = /[.:_-]/.exec(name.slice(1))?.[0];
  const tailPart = sep ? name.slice(name.lastIndexOf(sep)) : undefined;
  const dyn = tailPart ? new RegExp(`\\}${esc(tailPart)}["'\`]`) : undefined;
  for (const [, t] of s.texts) if (lit.test(t) || (dyn && dyn.test(t))) return true;
  return false;
}

/** The consumer's source with interface / type bodies blanked out (so type members do not count as values). */
const untypedCache = new WeakMap<Surface, string[]>();
function untypedTexts(s: Surface): string[] {
  const hit = untypedCache.get(s);
  if (hit) return hit;
  const out = [...s.texts.values()].map((text) => {
    let t = text;
    for (const m of text.matchAll(/\b(?:interface\s+\w+[^{]*|type\s+\w+[^=]*=\s*)\{/g)) {
      const open = (m.index ?? 0) + m[0].length - 1;
      let d = 0, end = open;
      for (let i = open; i < text.length && i < open + 20_000; i++) {
        if (text[i] === "{") d++;
        else if (text[i] === "}") { d--; if (d === 0) { end = i; break; } }
      }
      t = t.slice(0, open) + " ".repeat(end - open + 1) + t.slice(end + 1);
    }
    return t;
  });
  untypedCache.set(s, out);
  return out;
}

/** The consumer's own code gives the field a value (a client-side computed field): an object key or an assignment. */
function assignedLocally(s: Surface, name: string): boolean {
  const re = new RegExp(`(?<![?.]\\s*)(?<![\\w$])${esc(name)}\\s*:(?!:)|\\.${esc(name)}\\s*=(?![=>])`);
  return untypedTexts(s).some((t) => re.test(t));
}

export interface CompareOpts {
  /** producer routes the producer's diff changed (changedRoutes) – enables the "not the route the UI uses" check */
  changedRoutes?: Route[];
  /** files changed by each side's diff: findings that touch neither are pre-existing and only minor */
  changedFiles?: { producer?: string[]; consumer?: string[] };
}

/**
 * What does not join up between a producer (backend) and a consumer (frontend). Each issue quotes the code on both
 * sides. Strong evidence only (see the file comment); pre-existing mismatches are minor.
 */
export function compareContract(producer: Surface, consumer: Surface, opts: CompareOpts = {}): { issues: ContractIssue[]; matched: number } {
  const issues: ContractIssue[] = [];
  const prefixes = [...producer.prefixes, ...consumer.prefixes];
  const pChanged = new Set(opts.changedFiles?.producer ?? []), cChanged = new Set(opts.changedFiles?.consumer ?? []);
  const known = !!opts.changedFiles;
  const touched = (pf?: string, cf?: string) => !known || (!!pf && pChanged.has(pf)) || (!!cf && cChanged.has(cf));
  const routes = [...producer.routes, ...(consumer !== producer ? consumer.routes : [])];
  let matched = 0;
  const callTo = new Map<Call, Route>();
  for (const c of consumer.calls) {
    const byPath = routes.filter((r) => pathsMatch(c.path, r.path, prefixes));
    const hit = byPath.find((r) => methodOk(c.method, r.method));
    if (hit) { callTo.set(c, hit); matched++; continue; }
    if (!producer.routes.length) continue;                   // nothing known about the producer: no claim
    const cref = ref(consumer, c.file, c.line);
    if (byPath.length) {
      const r = byPath[0];
      issues.push({ kind: "method_mismatch", severity: touched(r.file, c.file) ? (known && cChanged.has(c.file) ? "blocker" : "major") : "minor", name: `${c.method} ${c.path}`,
        message: `The UI calls ${c.method} ${c.path} (${cref}), but the backend only has ${byPath.map((x) => `${x.method} ${x.path}`).join(", ")} (${ref(producer, r.file, r.line)}).`,
        producerRef: ref(producer, r.file, r.line), consumerRef: cref, side: "consumer", evidence: [`${cref}: ${c.raw}`, `${ref(producer, r.file, r.line)}: ${r.method} ${r.path}`] });
      continue;
    }
    // no route at all: strong only when the path's last literal segment appears nowhere in the producer
    const lit = segs(c.path).filter((x) => x !== "{}" && !GENERIC_PREFIX.test(x)).pop();
    if (!lit || producer.routes.length < 2) continue;
    const absent = !mentions(producer, lit) && !mentions(producer, lit.replace(/-/g, "_"));
    issues.push({ kind: "no_route", severity: !touched(undefined, c.file) ? "minor" : absent && known && cChanged.has(c.file) ? "blocker" : "major", name: `${c.method} ${c.path}`,
      message: `The UI calls ${c.method} ${c.path} (${cref}), but no backend route matches it${absent ? ` – "${lit}" appears nowhere in the backend` : ""}.`,
      consumerRef: cref, side: "consumer", evidence: [`${cref}: ${c.raw}`] });
  }
  // fields the UI's types expect that the producer never mentions
  for (const [c, r] of callTo) {
    if (!c.fields.length) continue;
    const own = consumer.routes.includes(r);
    const prod = own ? consumer : producer;
    const missing = c.fields.filter((f) => !(r.fieldsKnown && (r.fields.includes(f.name) || r.fields.includes(snake(f.name)) || r.fields.includes(camel(f.name)))) && !mentions(prod, f.name) && !assignedLocally(consumer, f.name));
    for (const f of missing) {
      const cref = ref(consumer, c.file, c.line), pref = ref(prod, r.file, r.line);
      issues.push({ kind: "orphan_field", severity: !touched(r.file, c.file) ? "minor" : f.optional ? "major" : "blocker", name: f.name,
        message: `The UI expects the field "${f.name}"${c.typeName ? ` (type ${c.typeName})` : ""} from ${r.method} ${r.path}, but the backend never produces it – build it on the backend or remove it from the UI.`,
        producerRef: pref, consumerRef: cref, side: "consumer", evidence: [`${cref}: ${c.raw}`, `${pref}: ${r.method} ${r.path}${r.fieldsKnown ? ` returns ${truncate(r.fields.join(", "), 160)}` : ""}`] });
    }
  }
  // events the UI listens for that nothing emits (neither the producer nor the UI itself)
  const seenEv = new Set<string>();
  for (const l of consumer.listens) {
    if (seenEv.has(l.name)) continue;
    seenEv.add(l.name);
    if (eventProduced(producer, l.name)) continue;
    if (consumer.emits.some((e) => e.name === l.name && e.via !== "payload") || [...consumer.texts.values()].some((t) => new RegExp(`(?:emit|dispatch|publish|trigger|send)\\w*\\(\\s*(?:new\\s+CustomEvent\\(\\s*)?["'\`]${esc(l.name)}["'\`]`).test(t))) continue;
    if (!producer.texts.size) continue;
    const cref = ref(consumer, l.file, l.line);
    issues.push({ kind: "orphan_event", severity: !touched(undefined, l.file) ? "minor" : l.via === "message-type" ? "major" : "blocker", name: l.name,
      message: `The UI listens for the event "${l.name}" (${cref}), but the backend never emits it – emit it on the backend or remove the listener.`,
      consumerRef: cref, side: "consumer", evidence: [`${cref}: listens via ${l.via}`] });
  }
  // the producer's diff changed a route no consumer calls, while the consumer calls ANOTHER route of the same resource
  for (const r of opts.changedRoutes ?? []) {
    if (!MUTATING.has(r.method) && r.method !== "ANY") continue;
    const called = consumer.calls.some((c) => pathsMatch(c.path, r.path, prefixes) && methodOk(c.method, r.method));
    if (called) continue;
    const res = resourceOf(r.path);
    const siblings = consumer.calls.filter((c) => MUTATING.has(c.method) && pathsMatch(resourceOf(c.path), res, prefixes) && !pathsMatch(c.path, r.path, prefixes));
    // the sibling's own handler got the same change → both routes carry the logic
    const changedSet = new Set((opts.changedRoutes ?? []).map((x) => `${x.method} ${x.path}`));
    const uncovered = siblings.filter((c) => { const t = callTo.get(c); return !t || !changedSet.has(`${t.method} ${t.path}`); });
    if (!uncovered.length) continue;
    const c = uncovered[0];
    const t = callTo.get(c);
    const pref = ref(producer, r.file, r.line), cref = ref(consumer, c.file, c.line);
    issues.push({ kind: "route_mismatch", severity: known && !cChanged.has(c.file) && !pChanged.has(r.file) ? "minor" : known && cChanged.has(c.file) ? "blocker" : "major", name: `${r.method} ${r.path}`,
      message: `New logic is not on the route the UI uses: the backend change is on ${r.method} ${r.path} (${pref}), but the UI saves through ${c.method} ${c.path} (${cref})${t ? `, handled by ${ref(producer, t.file, t.line)}` : ""} – move the logic or the call so both use one route.`,
      producerRef: pref, consumerRef: cref, side: "consumer", evidence: [`${pref}: changed ${r.method} ${r.path}${r.handler ? ` (${r.handler})` : ""}`, `${cref}: ${c.raw}`] });
  }
  // the consumer reaches none of this producer's routes: it does not talk to it (or the paths are unknown) – no claim
  if (!matched) return { issues: [], matched };
  return { issues: dedupe(issues), matched };
}

function dedupe(xs: ContractIssue[]): ContractIssue[] {
  const seen = new Set<string>();
  return xs.filter((x) => { const k = `${x.kind}|${x.name}|${x.consumerRef ?? ""}`; return seen.has(k) ? false : (seen.add(k), true); });
}

/** One line per issue, for prompts, messages and reworks. */
export function issueLines(issues: ContractIssue[]): string[] {
  return issues.map((x) => `[${x.severity}] ${x.message}`);
}

// ------------------------------------------------------------------ snapshots (the `contracts` table)

/** The scan's shape, stored per project + commit so the broker's contract() tool returns what the code really has. */
export function snapshotOf(s: Surface): Record<string, unknown> {
  return {
    summary: `Static scan of ${s.label}: ${s.routes.length} routes, ${s.calls.length} API calls, ${new Set(s.emits.map((e) => e.name)).size} events emitted, ${new Set(s.listens.map((e) => e.name)).size} listened for`,
    routes: s.routes.slice(0, 300).map((r) => ({ method: r.method, path: r.path, ref: `${r.file}:${r.line}`, handler: r.handler, fields: r.fields.slice(0, 40) })),
    calls: s.calls.slice(0, 300).map((c) => ({ method: c.method, path: c.path, ref: `${c.file}:${c.line}`, type: c.typeName, fields: c.fields.map((f) => f.name).slice(0, 40) })),
    emits: [...new Set(s.emits.map((e) => e.name))].slice(0, 100),
    listens: [...new Set(s.listens.map((e) => e.name))].slice(0, 100),
    prefixes: s.prefixes,
  };
}

export const snapshotKey = (projectId: string, sha: string) => `scan:${projectId}:${sha}`;

export function saveSnapshot(projectId: string, sha: string, s: Surface): void {
  try {
    db().prepare("INSERT OR REPLACE INTO contracts (root_id, version, items, reason, created_at) VALUES (?, 1, ?, ?, ?)")
      .run(snapshotKey(projectId, sha), JSON.stringify(snapshotOf(s)), "static scan", new Date().toISOString());
  } catch { /* a snapshot never stops the work */ }
}

/** The stored scan of a project at a commit, else its newest scan. */
export function loadSnapshot(projectId: string, sha?: string): (Record<string, any> & { sha: string; at: string }) | undefined {
  try {
    const row = (sha ? db().prepare("SELECT root_id, items, created_at FROM contracts WHERE root_id=?").get(snapshotKey(projectId, sha)) : undefined)
      ?? db().prepare("SELECT root_id, items, created_at FROM contracts WHERE root_id LIKE ? ORDER BY created_at DESC LIMIT 1").get(`scan:${projectId}:%`);
    if (!row) return undefined;
    const r = row as any;
    return { ...safeJson<Record<string, any>>(r.items, {}), sha: String(r.root_id).split(":").pop()!, at: r.created_at };
  } catch { return undefined; }
}

/** The stored scan as text for the broker / prompts. */
export function snapshotText(snap: Record<string, any> | undefined, max = 6000): string {
  if (!snap) return "";
  const lines = [
    snap.summary ?? "",
    ...(snap.routes ?? []).slice(0, 60).map((r: any) => `- route ${r.method} ${r.path} (${r.ref})${r.fields?.length ? ` → ${r.fields.join(", ")}` : ""}`),
    ...(snap.calls ?? []).slice(0, 60).map((c: any) => `- call ${c.method} ${c.path} (${c.ref})${c.fields?.length ? ` reads ${c.fields.join(", ")}` : ""}`),
    (snap.emits ?? []).length ? `- emits: ${snap.emits.join(", ")}` : "",
    (snap.listens ?? []).length ? `- listens: ${snap.listens.join(", ")}` : "",
  ].filter(Boolean);
  return truncate(lines.join("\n"), max);
}

// ------------------------------------------------------------------ one call for the steps

export interface SideInput { dir: string; label: string; baseSha?: string; projectId?: string }

/**
 * Compare two checked-out sides (each a folder at its commit, with its base to know what its diff changed). Works out
 * which is the producer from the code (routes vs calls), stores both snapshots and returns the issues.
 */
export function compareSides(a: SideInput, b: SideInput): { issues: ContractIssue[]; producer?: string; consumer?: string; matched: number } {
  const sa = scanRepo(a.dir, a.label), sb = scanRepo(b.dir, b.label);
  for (const [side, s] of [[a, sa], [b, sb]] as const) {
    if (side.projectId) { try { saveSnapshot(side.projectId, G.headSha(side.dir), s); } catch { /* not a git folder */ } }
  }
  const out: ContractIssue[] = [];
  let matched = 0, producer: string | undefined, consumer: string | undefined;
  const run = (p: Surface, pi: SideInput, c: Surface, ci: SideInput) => {
    if (!p.routes.length || !c.calls.length) return;
    const pH = pi.baseSha ? diffHunks(pi.dir, pi.baseSha) : undefined;
    const cH = ci.baseSha ? diffHunks(ci.dir, ci.baseSha) : undefined;
    const r = compareContract(p, c, {
      changedRoutes: pH ? changedRoutes(p, pH) : undefined,
      changedFiles: pH || cH ? { producer: [...(pH?.keys() ?? [])], consumer: [...(cH?.keys() ?? [])] } : undefined,
    });
    out.push(...r.issues);
    matched += r.matched;
    producer ??= pi.label; consumer ??= ci.label;
  };
  run(sa, a, sb, b);
  run(sb, b, sa, a);
  return { issues: out, producer, consumer, matched };
}
