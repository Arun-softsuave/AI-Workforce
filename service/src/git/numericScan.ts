import { moneyFactFor } from "../brain/repoFacts.js";
import { git } from "./git.js";

/**
 * Money held as a floating-point number, over ADDED lines of a unified diff (in the style of secretScan.ts).
 * A float loses cents (0.1 + 0.2 != 0.3): a money-like name (price, amount, total, fee…) typed float, stored in a Float
 * column, parsed with parseFloat / Number / float(), or rounded with round(x, 2).
 * Severity: major when the repository already keeps money exactly (Decimal, Numeric columns, integer cents, a money
 * library) – the change breaks its own convention; minor otherwise (worth a look, the repo has no rule yet).
 * Test files, fixtures, lock files, docs and comments are not scanned.
 */
export interface NumericFinding { rule: string; file: string; line: number; detail: string; severity: "major" | "minor" }

const MONEY_WORDS = new Set(["price", "prices", "amount", "amounts", "budget", "budgets", "cost", "costs", "total", "totals", "subtotal", "fee", "fees",
  "money", "salary", "salaries", "balance", "balances", "tax", "taxes", "discount", "payment", "payments", "refund", "refunds", "wage", "wages",
  "revenue", "charge", "charges", "invoice", "payout", "spend", "income", "expense", "expenses", "earnings", "tip", "fare", "rent", "deposit"]);
/** A name part that says it is a count or a measure, not money ("totalCount", "total_pages", "costMs"). */
const NOT_MONEY = new Set(["count", "counts", "pages", "page", "items", "item", "rows", "records", "tests", "time", "ms", "seconds", "secs", "size", "length",
  "num", "number", "index", "id", "ids", "percent", "pct", "ratio", "rate", "score", "weight", "tokens", "lines", "hits", "votes", "width", "height"]);

/** "unitPrice" / "unit_price" / "UNIT_PRICE" → ["unit", "price"]. */
function nameParts(id: string): string[] {
  return id.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[_\W]+/).filter(Boolean);
}
export function isMoneyName(id: string): boolean {
  const parts = nameParts(id);
  return parts.some((p) => MONEY_WORDS.has(p)) && !parts.some((p) => NOT_MONEY.has(p));
}
/** The first money-like identifier in a piece of code, or undefined. */
function moneyIn(text: string): string | undefined {
  for (const m of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) if (isMoneyName(m[0])) return m[0];
  return undefined;
}

const CODE_FILE = /\.(py|pyi|ts|tsx|js|jsx|mjs|cjs|java|kt|kts|go|cs|rb|php|sql|scala|swift|dart|rs)$/i;
const SKIP_FILE = /(^|\/)(tests?|__tests__|__mocks__|spec|specs|fixtures?|testdata|e2e|mocks?|docs?|examples?|vendor|node_modules|dist|build)\/|(^|\/)test_[^/]+\.py$|_test\.(py|go)$|[._-](test|spec|stories)\.[a-z]+$|(^|\/)conftest\.py$|\.(lock|snap|md|json|ya?ml)$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|uv\.lock|Pipfile\.lock)$/i;
export const numericScanFile = (file: string) => CODE_FILE.test(file) && !SKIP_FILE.test(file.replace(/\\/g, "/"));

/** The line without its comment (a whole-line comment → ""). Hash comments only where the language uses them. */
function codeOf(line: string, file: string): string {
  const t = line.trim();
  if (/^(\/\/|\/\*|\*|#|--|<!--)/.test(t) && !(t.startsWith("#") && /\.(ts|tsx|js|jsx|mjs|cjs|java|kt|go|cs|rs|swift|dart|scala)$/i.test(file))) return "";
  const hash = /\.(py|pyi|rb)$/i.test(file);
  // a trailing comment (not inside a simple string: good enough for a hint, never for a block)
  const sql = /\.sql$/i.test(file);
  return line.replace(hash ? /\s#(?!\{).*$/ : sql ? /\s--.*$/ : /\s\/\/.*$/, "");
}

const ID = "([A-Za-z_][A-Za-z0-9_]*)";
type Rule = { id: string; re: RegExp; money: (m: RegExpExecArray) => string | undefined; detail: (name: string, m: RegExpExecArray) => string };
const RULES: Rule[] = [
  // Python / pydantic / dataclass hint: `price: float`, `amount: Optional[float]`, `total: float | None`, `Mapped[float]`
  { id: "float-type", re: new RegExp(`\\b${ID}\\s*:\\s*(?:Optional\\[\\s*float\\s*\\]|Mapped\\[\\s*(?:Optional\\[\\s*)?float|float\\b)`), money: (m) => (isMoneyName(m[1]) ? m[1] : undefined),
    detail: (n) => `"${n}" is typed float` },
  // a Float DB column: SQLAlchemy Column(Float) / mapped_column(Float), Django FloatField, SQL FLOAT / DOUBLE / REAL
  { id: "float-column", re: new RegExp(`\\b${ID}\\s*[:=][^=]*?\\b(?:Column|mapped_column)\\(\\s*(?:\\w+\\.)?(Float|Double|REAL)\\b`), money: (m) => (isMoneyName(m[1]) ? m[1] : undefined),
    detail: (n, m) => `"${n}" is stored in a ${m[2]} column` },
  { id: "float-column", re: new RegExp(`\\bColumn\\(\\s*["']${ID}["']\\s*,\\s*(?:\\w+\\.)?(Float|Double|REAL)\\b`), money: (m) => (isMoneyName(m[1]) ? m[1] : undefined),
    detail: (n, m) => `column "${n}" is ${m[2]}` },
  { id: "float-column", re: new RegExp(`\\b${ID}\\s*=\\s*(?:\\w+\\.)*(FloatField|DoubleField)\\(`), money: (m) => (isMoneyName(m[1]) ? m[1] : undefined),
    detail: (n, m) => `"${n}" is stored in a ${m[2]}` },
  { id: "float-column", re: new RegExp(`^\\s*"?${ID}"?\\s+(FLOAT|DOUBLE(?:\\s+PRECISION)?|REAL)\\b`, "i"), money: (m) => (isMoneyName(m[1]) ? m[1] : undefined),
    detail: (n, m) => `column "${n}" is ${m[2].toUpperCase()}` },
  // Java / C# / Kotlin / Go declarations: `double price`, `float amount`, `amount float64`, `val total: Double`
  { id: "float-type", re: new RegExp(`\\b(?:double|float|Double|Float)\\s+${ID}\\b`), money: (m) => (isMoneyName(m[1]) ? m[1] : undefined),
    detail: (n) => `"${n}" is declared as a floating-point number` },
  { id: "float-type", re: new RegExp(`\\b${ID}\\s*:?\\s+(?:float32|float64)\\b|\\b${ID}\\s*:\\s*(?:Double|Float)\\b`), money: (m) => { const n = m[1] ?? m[2]; return n && isMoneyName(n) ? n : undefined; },
    detail: (n) => `"${n}" is declared as a floating-point number` },
  // parsing money into a float: parseFloat(req.body.amount), Number(price), float(row["total"]), total = parseFloat(x)
  { id: "float-parse", re: /\b(parseFloat|Number|float|Double\.parseDouble|parseDouble)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/, money: (m) => moneyIn(m[2]),
    detail: (n, m) => `${m[1]}(…) turns "${n}" into a floating-point number` },
  { id: "float-parse", re: new RegExp(`\\b${ID}\\s*=\\s*(parseFloat|Number|float)\\s*\\(`), money: (m) => (isMoneyName(m[1]) ? m[1] : undefined),
    detail: (n, m) => `"${n}" is set from ${m[2]}(…) – a floating-point number` },
  // rounding money to cents on a float: round(total, 2), Math.round(price * 100) / 100
  { id: "float-round", re: /\bround\s*\(([^,()]*(?:\([^()]*\)[^,()]*)*),\s*2\s*\)/, money: (m) => moneyIn(m[1]),
    detail: (n) => `round(${n}, 2) rounds a float to cents – the float error is already in it` },
  { id: "float-round", re: /Math\.round\s*\(([^)]*)\*\s*100\s*\)\s*\/\s*100\b/, money: (m) => moneyIn(m[1]),
    detail: (n) => `Math.round(${n} * 100) / 100 rounds a float to cents` },
];

/** Scan the ADDED lines of a unified diff. `severity` comes from moneyConvention() (major when the repo keeps money exactly). */
export function numericScan(diff: string, severity: "major" | "minor" = "minor"): NumericFinding[] {
  const out: NumericFinding[] = [];
  let file = "";
  let lineNo = 0;
  for (const raw of String(diff ?? "").split("\n")) {
    if (raw.startsWith("+++ ")) { file = raw.replace(/^\+\+\+ (b\/)?/, "").trim(); continue; }
    if (raw.startsWith("--- ") || raw.startsWith("diff --git")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) { lineNo = Number(hunk[1]); continue; }
    if (raw.startsWith("-")) continue;
    const added = raw.startsWith("+");
    const here = lineNo;
    if (raw.startsWith("+") || raw.startsWith(" ")) lineNo++;
    if (!added || !file || file === "/dev/null" || !numericScanFile(file)) continue;
    const code = codeOf(raw.slice(1), file);
    if (!code.trim()) continue;
    for (const r of RULES) {
      const m = r.re.exec(code);
      const name = m ? r.money(m) : undefined;
      if (!m || !name) continue;
      out.push({ rule: r.id, file, line: here, detail: `${r.detail(name, m)}: \`${code.trim().slice(0, 100)}\``, severity });
      break;
    }
  }
  return out;
}

/** What says this repository keeps money exactly. Searched in the given revision's tree (the base: what the repo ALREADY does). */
const EXACT_MONEY = String.raw`\bDecimal\b|\bBigDecimal\b|\bNumeric\(|\bDECIMAL\(|\bNUMERIC\(|DecimalField|\bdecimal\.Decimal|[a-z_]_cents\b|[a-z]Cents\b|\bcents\b|dinero|big\.js|decimal\.js|currency\.js|\bMoney\(`;

/**
 * The evidence ("file:line: text") that the repository already keeps money exactly, or undefined. Tests, lock files
 * and docs do not count. `rev`: the commit to search (the base), else the working tree.
 */
export function moneyConvention(dir: string, rev?: string): string | undefined {
  const spec = ["--", ".", ":(exclude,glob)**/test*/**", ":(exclude,glob)**/*test*", ":(exclude,glob)**/*spec*", ":(exclude,glob)**/*.lock", ":(exclude,glob)**/*lock.json", ":(exclude,glob)**/*.md", ":(exclude,glob)**/node_modules/**"];
  let out = "";
  try { out = git(dir, ["grep", "-n", "-I", "-E", "--max-count=1", EXACT_MONEY, ...(rev ? [rev] : []), ...spec], { allowFail: true }); } catch { return undefined; }
  const first = out.split("\n").find((l) => l.trim());
  if (!first) return undefined;
  const clean = rev && first.startsWith(`${rev}:`) ? first.slice(rev.length + 1) : first;
  const m = /^([^:]+):(\d+):(.*)$/.exec(clean);
  return m ? `${m[1]}:${m[2]}: ${m[3].trim().slice(0, 100)}` : clean.slice(0, 140);
}

/**
 * The diff's money findings with their severity: the repository is searched (at `rev`, the base) only when the diff has
 * a candidate, so a change without money costs nothing. `convention` is the evidence line behind "major".
 */
export function scanMoney(diff: string, dir: string, rev?: string): { findings: NumericFinding[]; convention?: string } {
  const found = numericScan(diff, "minor");
  if (!found.length) return { findings: [] };
  // 3.0: how this repository stores money, as Claude decided it from its models and migrations (brain/repoFacts.ts):
  // floats already → a minor note, not a blocker; exact → major with that evidence; mixed / not decided → the grep below
  const fact = dir ? moneyFactFor(dir) : undefined;
  if (fact?.storage === "none") return { findings: found };
  if (fact?.storage === "float") return { findings: found.map((f) => ({ ...f, detail: `${f.detail} – this repository already stores money as floats${fact.evidence ? ` (${fact.evidence})` : ""}` })) };
  if (fact?.storage === "exact") return { findings: found.map((f) => ({ ...f, severity: "major" as const, detail: `${f.detail} – the repo keeps money exactly (${fact.evidence || "decided from its models"})` })), convention: fact.evidence || "decided from the repository's models" };
  const convention = dir ? moneyConvention(dir, rev) : undefined;
  const where = convention?.split(": ")[0];
  return { findings: convention ? found.map((f) => ({ ...f, severity: "major" as const, detail: `${f.detail} – the repo keeps money exactly elsewhere (${where})` })) : found, convention };
}

/** One line per finding for warnings and the reviewer ("[major] app/models.py:12 – "price" is typed float: `price: float`"). */
export function numericFindingText(f: NumericFinding): string {
  return `[${f.severity}] ${f.file}:${f.line} – ${f.detail}`;
}
