#!/usr/bin/env node
// Watch a Claude-led ticket's session live, read-only: what it says and which tools it uses.
// Usage: node scripts/watch-lead.mjs KAN-79
// It only reads the session's transcript file; it never writes to the session.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ref = process.argv[2];
if (!ref) { console.log("Usage: node scripts/watch-lead.mjs KAN-79"); process.exit(1); }
const { db } = await import(new URL("../dist/core/db.js", import.meta.url).href);
const lead = db().prepare("SELECT id, data FROM tasks WHERE source_ref=? AND playbook='dev-claude' ORDER BY created_at DESC LIMIT 1").get(ref);
if (!lead) { console.log(`${ref} is not a Claude-led ticket.`); process.exit(1); }
const sessionId = JSON.parse(lead.data).lead?.sessionId;
if (!sessionId) { console.log(`${ref}'s session has not started yet – try again in a minute.`); process.exit(1); }
const root = path.join(os.homedir(), ".claude", "projects");
const file = fs.readdirSync(root).map((d) => path.join(root, d, `${sessionId}.jsonl`)).find((f) => fs.existsSync(f));
if (!file) { console.log(`No transcript found for session ${sessionId}.`); process.exit(1); }
console.log(`Watching ${ref} (session ${sessionId}) – Ctrl+C to stop.\n`);

const clip = (s, n = 160) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
function show(line) {
  let m; try { m = JSON.parse(line); } catch { return; }
  const at = (m.timestamp ?? "").slice(11, 19);
  const who = m.isSidechain ? "  helper" : "lead";
  for (const b of m.message?.content ?? []) {
    if (m.type === "assistant" && b.type === "text" && b.text?.trim()) console.log(`${at} ${who} 💬 ${clip(b.text, 300)}`);
    if (m.type === "assistant" && b.type === "tool_use") {
      const i = b.input ?? {};
      const what = i.file_path ?? i.command ?? i.pattern ?? i.description ?? i.subagent_type ?? i.text ?? i.summary ?? "";
      console.log(`${at} ${who} 🔧 ${b.name.replace(/^mcp__\w+?__/, "")} ${clip(what, 120)}`);
    }
  }
}
let pos = 0;
const read = () => {
  const size = fs.statSync(file).size;
  if (size <= pos) return;
  const fd = fs.openSync(file, "r");
  const buf = Buffer.alloc(size - pos);
  fs.readSync(fd, buf, 0, buf.length, pos);
  fs.closeSync(fd);
  pos = size;
  buf.toString("utf8").split("\n").filter(Boolean).forEach(show);
};
// the last ~40 events first, then live
const all = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
all.slice(-40).forEach(show);
pos = fs.statSync(file).size;
setInterval(read, 1000);
