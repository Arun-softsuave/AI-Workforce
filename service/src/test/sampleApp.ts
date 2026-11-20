import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

/**
 * 21 Nov (E1): the generic sample product in service/test-fixtures/sample-app (a FastAPI + Postgres backend with sign-up,
 * sign-in with an authenticator code and notes; a dependency-free web frontend with a Playwright spec). It lives outside
 * src, so the build never copies it: tests find it by walking up from wherever they run (src/test or dist/test).
 */
export function sampleAppDir(): string {
  let d = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const hit = path.join(d, "test-fixtures", "sample-app");
    if (fs.existsSync(path.join(hit, "backend", "pyproject.toml"))) return hit;
    const up = path.dirname(d);
    if (up === d) throw new Error("test-fixtures/sample-app not found above the test folder");
    d = up;
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/**
 * A git repository (with a bare "origin", main pushed) holding a copy of one part of the sample product.
 * `extra` files are written on top before the first commit (e.g. a .env made from .env.example).
 */
export function sampleRepo(part: "backend" | "frontend", name: string, extra: Record<string, string> = {}): { repo: string; origin: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `aiw-sample-${part}-`));
  const repo = path.join(base, name);
  const origin = path.join(base, `${name}.git`);
  fs.cpSync(path.join(sampleAppDir(), part), repo, { recursive: true, filter: (src) => !/[\\/](node_modules|\.venv|__pycache__|test-results)([\\/]|$)/.test(src) });
  for (const [rel, text] of Object.entries(extra)) { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); }
  execFileSync("git", ["init", "--bare", "-q", "-b", "main", origin]);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "dev@example.com");
  git(repo, "config", "user.name", "Dev");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "fetch", "-q", "origin");
  return { repo, origin };
}

export { git as sampleGit };
