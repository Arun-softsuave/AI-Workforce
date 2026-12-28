/**
 * 3.9.4 (O2–O3): Obsidian on the host – one Obsidian vault per notes space, so each project's graph shows only that
 * project. The team memory server's vault is laid out <vault>/<space>/<kind>/<note>.md; every <space> folder becomes its
 * own Obsidian vault, registered in Obsidian's vault list (%APPDATA%\obsidian\obsidian.json on Windows). The list is
 * written ONLY while Obsidian is not running (it rewrites the file on exit); while it runs, opening uses an
 * obsidian://open?path=… link (which registers the vault) and the rest wait for the next brain timer tick.
 * The per-space .obsidian config (graph colours by kind, replaced / wrong hidden) is written by the memory server.
 * Host only: the vault folder is workflow.v39.brainVaultDir (or AIW_BRAIN_VAULT); teammates use the web graph.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { v39On, loadSettings, getProject } from "../../core/config.js";
import { getMeta, setMeta } from "../../core/db.js";
import { logger } from "../../core/log.js";
import { KINDS, safeName } from "./notes.js";
import { spaceOf } from "./backend.js";

/** The memory server's vault folder on this computer (the host), or undefined (not the host). */
export function vaultRoot(): string | undefined {
  let v: unknown = process.env.AIW_BRAIN_VAULT;
  if (!v) { try { v = (loadSettings().workflow as any)?.v39?.brainVaultDir; } catch { /* no settings */ } }
  const d = typeof v === "string" && v.trim() ? path.resolve(v.trim()) : undefined;
  return d && fs.existsSync(d) ? d : undefined;
}

/** Obsidian's vault list file. */
export function obsidianConfigFile(): string {
  if (process.env.AIW_OBSIDIAN_CONFIG) return process.env.AIW_OBSIDIAN_CONFIG;
  if (process.platform === "win32") return path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "obsidian", "obsidian.json");
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "obsidian", "obsidian.json");
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "obsidian", "obsidian.json");
}

/** Is the Obsidian app running (it owns its vault list while it runs)? */
export function obsidianRunning(): boolean {
  if (process.env.AIW_OBSIDIAN_RUNNING) return process.env.AIW_OBSIDIAN_RUNNING === "1";
  try {
    if (process.platform === "win32") return /obsidian\.exe/i.test(execFileSync("tasklist", ["/FI", "IMAGENAME eq Obsidian.exe", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 10_000 }));
    execFileSync("pgrep", ["-xi", "obsidian"], { stdio: "ignore", timeout: 10_000, windowsHide: true });
    return true;
  } catch { return false; }
}

/** The space folders of the vault (a folder with at least one note-kind subfolder). */
export function spaceFolders(root = vaultRoot()): string[] {
  if (!root) return [];
  return fs.readdirSync(root).filter((d) => safeName(d) && !d.startsWith(".")).map((d) => path.join(root, d))
    .filter((d) => { try { return fs.statSync(d).isDirectory() && (KINDS as readonly string[]).some((k) => fs.existsSync(path.join(d, k))); } catch { return false; } });
}

interface ObsidianConfig { vaults?: Record<string, { path: string; ts?: number; open?: boolean }>; [k: string]: unknown }
const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

export function readObsidianConfig(): ObsidianConfig {
  try { return JSON.parse(fs.readFileSync(obsidianConfigFile(), "utf8")); } catch { return {}; }
}
export function isRegistered(dir: string, cfg = readObsidianConfig()): boolean {
  return Object.values(cfg.vaults ?? {}).some((v) => v?.path && same(v.path, dir));
}

export interface RegisterResult { added: string[]; pending: string[]; already: string[]; written: boolean; running: boolean; skipped?: string }

/**
 * Register every space folder as an Obsidian vault (new spaces included – called at service start and on the brain
 * timer). Written only while Obsidian is closed; otherwise the missing ones are kept as pending for the next try.
 */
export function registerVaults(o: { dirs?: string[] } = {}): RegisterResult {
  const res: RegisterResult = { added: [], pending: [], already: [], written: false, running: false };
  if (!v39On("brainObsidian")) return { ...res, skipped: "switched off (workflow.v39.brainObsidian)" };
  const dirs = o.dirs ?? spaceFolders();
  if (!dirs.length) return { ...res, skipped: vaultRoot() ? "no spaces in the vault yet" : "not the memory server host (workflow.v39.brainVaultDir not set)" };
  const cfg = readObsidianConfig();
  const missing = dirs.filter((d) => { if (isRegistered(d, cfg)) { res.already.push(d); return false; } return true; });
  if (!missing.length) { try { setMeta("brain.obsidian.pending", "[]"); } catch { /* no db */ } return res; }
  res.running = obsidianRunning();
  if (res.running) {
    res.pending = missing;
    try { setMeta("brain.obsidian.pending", JSON.stringify(missing)); } catch { /* no db */ }
    return res;
  }
  cfg.vaults = cfg.vaults ?? {};
  for (const d of missing) {
    let id = crypto.randomBytes(8).toString("hex");
    while (cfg.vaults[id]) id = crypto.randomBytes(8).toString("hex");
    cfg.vaults[id] = { path: path.resolve(d), ts: Date.now() };
    res.added.push(d);
  }
  const f = obsidianConfigFile();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  if (fs.existsSync(f)) fs.copyFileSync(f, `${f}.aiw-backup`);          // one backup of the last version we changed
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(cfg));
  fs.renameSync(`${f}.tmp`, f);
  res.written = true;
  try { setMeta("brain.obsidian.pending", "[]"); } catch { /* no db */ }
  logger.info("obsidian: vaults registered", { added: res.added.map((d) => path.basename(d)) });
  return res;
}

/** The project's space folder in the host vault, or undefined. */
export function spaceDir(projectId: string): string | undefined {
  const root = vaultRoot();
  if (!root || !getProject(projectId)) return undefined;
  const d = path.join(root, spaceOf(projectId));
  return fs.existsSync(d) ? d : undefined;
}

/** The obsidian:// link for a space (or one note in it). A registered vault opens by name; otherwise by path (registers it). */
export function obsidianUri(dir: string, file?: string): string {
  const reg = isRegistered(dir);
  const base = reg ? `obsidian://open?vault=${encodeURIComponent(path.basename(dir))}` : `obsidian://open?path=${encodeURIComponent(path.resolve(file ? path.join(dir, file) : dir))}`;
  return reg && file ? `${base}&file=${encodeURIComponent(file.replace(/\\/g, "/").replace(/\.md$/, ""))}` : base;
}

/** Open the project's space in Obsidian (registering first when Obsidian is closed). Returns the link used. */
export function openInObsidian(projectId: string, o: { open?: (uri: string) => void } = {}): { uri: string; space: string; registered: boolean } {
  if (!v39On("brainObsidian")) throw new Error("Obsidian integration is switched off (workflow.v39.brainObsidian)");
  const dir = spaceDir(projectId);
  if (!dir) throw new Error(vaultRoot() ? `no notes space for ${projectId} in the vault yet` : "this computer is not the memory server host – use: aiw brain graph");
  registerVaults({ dirs: [dir] });
  const uri = obsidianUri(dir);
  (o.open ?? defaultOpen)(uri);
  return { uri, space: path.basename(dir), registered: isRegistered(dir) };
}

function defaultOpen(uri: string): void {
  if (process.env.AIW_NO_BROWSER === "1") return;
  if (process.platform === "win32") spawn("cmd", ["/c", "start", "", uri.replace(/&/g, "^&")], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  else spawn(process.platform === "darwin" ? "open" : "xdg-open", [uri], { detached: true, stdio: "ignore", windowsHide: true }).unref();
}

/** Host check for the dashboard button. */
export function isHost(): boolean { return !!vaultRoot(); }
export function pendingVaults(): string[] { try { return JSON.parse(getMeta("brain.obsidian.pending") ?? "[]"); } catch { return []; } }
