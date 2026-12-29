#!/usr/bin/env node
// aiw-memory-server CLI: serve | invite <name> | revoke <name>
import { resolve } from "node:path";
import { createMemoryServer, scheduleBackups } from "./server.js";
import { invite, revoke } from "./auth.js";

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) { const k = a.slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true"; out[k] = v; }
    else out._.push(a);
  }
  return out;
}

const USAGE = `Usage:
  aiw-memory-server serve --vault <dir> [--port 8787] [--host 127.0.0.1] [--backup-dir <dir>] [--no-watch]
  aiw-memory-server invite <name> --vault <dir>
  aiw-memory-server revoke <name> --vault <dir>`;

const a = args(process.argv.slice(2));
const cmd = a._[0] || "serve";
const vault = a.vault || process.env.AIW_MEMORY_VAULT;
if (cmd === "help" || a.help) { console.log(USAGE); process.exit(0); }
if (!vault) { console.error("--vault <dir> is required\n" + USAGE); process.exit(2); }
const vaultDir = resolve(vault);

if (cmd === "invite") {
  if (!a._[1]) { console.error(USAGE); process.exit(2); }
  const key = invite(vaultDir, a._[1]);
  console.log(`API key for ${a._[1]} (shown once, store it safely):\n${key}`);
} else if (cmd === "revoke") {
  if (!a._[1]) { console.error(USAGE); process.exit(2); }
  console.log(revoke(vaultDir, a._[1]) ? `revoked ${a._[1]}` : `no key for ${a._[1]}`);
} else if (cmd === "serve") {
  const port = Number(a.port || process.env.PORT || 8787);
  const host = a.host || "127.0.0.1";
  const backupDir = a["backup-dir"] && a["backup-dir"] !== "true" ? resolve(a["backup-dir"]) : `${vaultDir}-backups`;
  const { server } = await createMemoryServer({ vault: vaultDir, backupDir, ...(a["no-watch"] ? { watch: false } : {}) });
  if (a["backup-dir"]) scheduleBackups(vaultDir, backupDir);
  server.listen(port, host, () => console.log(`aiw-memory-server listening on http://${host}:${port} (vault ${vaultDir})`));
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
} else { console.error(USAGE); process.exit(2); }
