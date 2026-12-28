// Per-user API keys, stored as SHA-256 hashes in <vault>/.keys.json (never committed).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const hash = (k) => createHash("sha256").update(k).digest();

function file(vault) { return join(vault, ".keys.json"); }

export function loadKeys(vault) {
  const f = file(vault);
  if (!existsSync(f)) return { users: {} };
  try { return JSON.parse(readFileSync(f, "utf8")); } catch { return { users: {} }; }
}

function saveKeys(vault, data) {
  mkdirSync(vault, { recursive: true });
  const f = file(vault);
  writeFileSync(f + ".tmp", JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(f + ".tmp", f);
}

/** Create (or rotate) a key for name; returns the plain key, shown once. */
export function invite(vault, name) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,63}$/.test(name)) throw new Error("name must be 1-64 chars: letters, digits, _ . @ -");
  const key = "aiwm_" + randomBytes(24).toString("base64url");
  const data = loadKeys(vault);
  data.users[name] = { hash: hash(key).toString("hex"), created: new Date().toISOString() };
  saveKeys(vault, data);
  return key;
}

export function revoke(vault, name) {
  const data = loadKeys(vault);
  if (!data.users[name]) return false;
  delete data.users[name];
  saveKeys(vault, data);
  return true;
}

/** Returns the user name for a valid bearer header, or null. */
export function authenticate(vault, header) {
  const m = /^Bearer\s+(\S+)$/i.exec(header || "");
  if (!m) return null;
  const h = hash(m[1]);
  let found = null;
  for (const [name, u] of Object.entries(loadKeys(vault).users)) {
    const stored = Buffer.from(String(u.hash || ""), "hex");
    if (stored.length === h.length && timingSafeEqual(stored, h)) found = name;
  }
  return found;
}
