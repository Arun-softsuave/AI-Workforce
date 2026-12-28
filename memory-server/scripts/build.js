// Build = syntax-check every source file and copy src/ to dist/ (plain ESM, no compiler needed).
import { readdirSync, mkdirSync, copyFileSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "src");
const dist = join(root, "dist");
if (existsSync(dist)) for (const f of readdirSync(dist)) rmSync(join(dist, f), { force: true });
mkdirSync(dist, { recursive: true });
for (const f of readdirSync(src)) {
  if (!f.endsWith(".js")) continue;
  execFileSync(process.execPath, ["--check", join(src, f)], { stdio: "inherit" });
  copyFileSync(join(src, f), join(dist, f));
}
console.log("built dist/");
