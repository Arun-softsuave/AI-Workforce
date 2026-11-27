/**
 * 27 Nov (KAN-90): the repo's own commit hooks (pre-commit, husky, lefthook …) check every file a MERGE commit brings in,
 * including the base branch's own files that the team already merged on GitHub (where local hooks never run). A test
 * file full of fake secrets on dev then blocked every local "merge dev in" – and the plugin only said "the git hook
 * refused", so the ticket sat paused for hours.
 *
 * Rule: a hook failure that names ONLY files whose content is exactly the base branch's (this work never touched them)
 * is not this work's problem – the merge is committed without the local hooks and that is recorded. Any failure that
 * names a file this work changed, or names no file at all, stays a pause – with the hook and the files named.
 */
import * as G from "./git.js";

/** Hook names that failed, from pre-commit style "name.....Failed" lines or husky/lefthook "hook-name failed" lines. */
export function failedHooks(output: string): string[] {
  const names = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s*(.+?)\.{3,}\s*Failed\b/.exec(line) || /^\s*-\s*hook id:\s*(\S+)/.exec(line) || /^\s*[✖×]\s*(\S.+?)\s*(?:\(|$)/.exec(line);
    if (m) names.add(m[1].trim());
  }
  return [...names].slice(0, 6);
}

/** Staged paths that the hook output mentions (forward or back slashes). */
export function blamedFiles(output: string, staged: string[]): string[] {
  const text = output.replace(/\\/g, "/");
  return staged.filter((f) => f && text.includes(f));
}

export type HookCommit = { ok: true; bypassed?: { hooks: string[]; files: string[] } } | { ok: false; reason: string };

/**
 * Commit the staged merge. When the hook refuses it, commit without the local hooks only if every file it names is
 * identical to `baseRef` (came in from the base untouched); otherwise return a reason that names the hook and files.
 */
export function commitMerge(wt: string, msg: string, baseRef: string): HookCommit {
  let output = "";
  try { G.git(wt, ["commit", "--quiet", "--no-edit", "-m", msg]); return { ok: true }; } catch (e: any) { output = String(e?.message ?? e); }
  const staged = G.git(wt, ["diff", "--cached", "--name-only"], { allowFail: true }).split("\n").map((s) => s.trim()).filter(Boolean);
  const hooks = failedHooks(output);
  const named = blamedFiles(output, staged);
  const ours = named.filter((f) => G.git(wt, ["diff", "--cached", "--name-only", baseRef, "--", f], { allowFail: true }).trim() !== "");
  const label = hooks.length ? hooks.join(", ") : "a commit hook";
  if (!named.length) return { ok: false, reason: `the repo's ${label} refused the merge commit: ${firstLines(output)}` };
  if (ours.length) return { ok: false, reason: `the repo's ${label} refused the merge commit because of this work's files: ${ours.slice(0, 5).join(", ")}` };
  try { G.git(wt, ["commit", "--quiet", "--no-verify", "--no-edit", "-m", msg]); }
  catch (e: any) { return { ok: false, reason: `the merge commit failed: ${firstLines(String(e?.message ?? e))}` }; }
  return { ok: true, bypassed: { hooks, files: named } };
}

function firstLines(s: string): string {
  return s.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^git commit failed:?$/.test(l)).slice(0, 3).join(" · ").slice(0, 300);
}
