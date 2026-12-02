import fs from "node:fs";
import path from "node:path";

/**
 * 3.3 (D3): two migration "heads" after bringing in the latest base – a teammate's migration landed on the base with the
 * same parent as this work's (KAN-127, 2 Dec: `0132_notifications` / `0133_mfa_reset_requests` on dev next to our
 * `0132_finance_review…`): `alembic upgrade head` fails in CI ("Multiple head revisions"). Found from the migration files
 * themselves (revision / down_revision) – no Python, no database – right after the rebase, before the final tests run.
 * Alembic only for now (the common Python one); other tools return [] and the final check's CI run still catches it.
 */
export interface Migration { file: string; rev: string; down: string[] }

const SKIP = /^(\.venv[^/]*|venv|env|node_modules|__pycache__|\.git|dist|build|site-packages)$/i;

/** The folders Alembic keeps its versions in: alembic.ini's script_location + /versions, else any "versions" folder next to an env.py. */
export function alembicVersionDirs(repo: string): string[] {
  const out = new Set<string>();
  try {
    const ini = fs.readFileSync(path.join(repo, "alembic.ini"), "utf8");
    const loc = /^\s*script_location\s*=\s*(.+)$/m.exec(ini)?.[1]?.trim().replace(/%\(here\)s[\\/]?/, "");
    if (loc) { const d = path.join(repo, loc, "versions"); if (fs.existsSync(d)) out.add(d); }
  } catch { /* no alembic.ini at the root */ }
  if (!out.size) {
    const walk = (dir: string, depth: number) => {
      if (depth > 4) return;
      let es: fs.Dirent[] = [];
      try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      if (es.some((e) => e.isFile() && e.name === "env.py") && es.some((e) => e.isDirectory() && e.name === "versions")) out.add(path.join(dir, "versions"));
      for (const e of es) if (e.isDirectory() && !SKIP.test(e.name) && !e.name.startsWith(".")) walk(path.join(dir, e.name), depth + 1);
    };
    walk(repo, 0);
  }
  return [...out];
}

/** revision / down_revision of one migration file's text (down_revision may be None, a string, or a tuple for a merge). */
export function parseMigration(text: string): { rev?: string; down: string[] } {
  const rev = /^revision(?:\s*:\s*[^=\n]+)?\s*=\s*["']([^"']+)["']/m.exec(text)?.[1];
  // the real assignment: at the start of a line, its value a string, a tuple / list or a bare None – not a docstring that
  // merely mentions "down_revision=None; …" (seen in a real repository)
  const m = /^down_revision(?:\s*:\s*[^=\n]+)?\s*=\s*(?=["'([]|None\s*(?:#.*)?$)/m.exec(text);
  let d = "";
  if (m) {
    const rest = text.slice(m.index + m[0].length);
    // a merge lists its parents in a tuple / list, often over several lines: read up to the closing bracket
    const open = rest[0];
    d = open === "(" || open === "[" ? rest.slice(0, Math.max(0, rest.indexOf(open === "(" ? ")" : "]")) + 1) : rest.split(/\r?\n/)[0];
  }
  const down = [...d.matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
  return { rev, down };
}

export function alembicMigrations(repo: string): Migration[] {
  const out: Migration[] = [];
  for (const dir of alembicVersionDirs(repo)) {
    let files: string[] = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".py") && !f.startsWith("__")); } catch { continue; }
    for (const f of files) {
      const p = parseMigration(fs.readFileSync(path.join(dir, f), "utf8"));
      if (p.rev) out.push({ file: path.relative(repo, path.join(dir, f)).replace(/\\/g, "/"), rev: p.rev, down: p.down });
    }
  }
  return out;
}

/** Migrations nobody builds on (the heads). One is normal; more than one means two lines of migrations. */
export function migrationHeads(migs: Migration[]): Migration[] {
  const parents = new Set(migs.flatMap((m) => m.down));
  return migs.filter((m) => !parents.has(m.rev));
}

/**
 * The mechanical fix for the usual clash (one migration of ours, one head of the base): our migration now builds on the
 * base's newest – its down_revision (and the "Revises:" line of its header) point to the other head. Returns the file
 * changed, or undefined when the clash isn't that simple (left to the final check's fix rounds).
 */
export function rechainMigration(repo: string, clash: { ours: Migration[]; theirs: Migration[] }): string | undefined {
  if (clash.ours.length !== 1 || clash.theirs.length !== 1) return undefined;
  const ours = clash.ours[0], theirs = clash.theirs[0];
  if (ours.down.length !== 1) return undefined;                    // a merge migration of ours – not touched
  const p = path.join(repo, ours.file);
  let text = fs.readFileSync(p, "utf8");
  const old = ours.down[0];
  const before = text;
  text = text.replace(/^(\s*down_revision(?:\s*:\s*[^=]+)?\s*=\s*)(["'])[^"']+\2/m, `$1$2${theirs.rev}$2`)
    .replace(new RegExp(`^(Revises:\\s*)${old.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m"), `$1${theirs.rev}`);
  if (text === before) return undefined;
  fs.writeFileSync(p, text);
  return ours.file;
}

/**
 * The clash this work caused: more than one head, and one of them is a migration this work added. Returns this work's
 * head(s) and the other head(s) (the base's newest) – what the fix needs – or undefined when there is no clash.
 */
export function migrationClash(repo: string, changedFiles: string[]): { ours: Migration[]; theirs: Migration[] } | undefined {
  const heads = migrationHeads(alembicMigrations(repo));
  if (heads.length < 2) return undefined;
  const changed = new Set(changedFiles.map((f) => f.replace(/\\/g, "/")));
  const ours = heads.filter((h) => changed.has(h.file));
  const theirs = heads.filter((h) => !changed.has(h.file));
  return ours.length && theirs.length ? { ours, theirs } : undefined;
}
