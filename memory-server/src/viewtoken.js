// 3.9.3 (G7): short-lived signed view tokens for the web graph – a browser cannot send a GitHub token, so a signed-in
// client (GitHub or invite key, with read access to the space) asks POST /view-token and opens /graph?vt=<token>.
// A token gives READ access to ONE space only, for at most 12 hours. The HMAC secret lives in <vault>/.viewkey (git-ignored).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MAX_TTL_SEC = 12 * 3600;

function secret(vault) {
  const f = join(vault, ".viewkey");
  if (existsSync(f)) { const s = readFileSync(f, "utf8").trim(); if (s.length >= 32) return s; }
  const s = randomBytes(32).toString("hex");
  writeFileSync(f, s, { mode: 0o600 });
  return s;
}

const sign = (vault, payload) => createHmac("sha256", secret(vault)).update(payload).digest("base64url");

/** Issue a token for one space. ttlSec is capped to 12 h (min 1 s). */
export function issueViewToken(vault, space, sub, ttlSec = MAX_TTL_SEC) {
  const ttl = Math.max(1, Math.min(MAX_TTL_SEC, Math.floor(Number(ttlSec) || MAX_TTL_SEC)));
  const exp = Date.now() + ttl * 1000;
  const payload = Buffer.from(JSON.stringify({ space, sub: String(sub || ""), exp })).toString("base64url");
  return { token: `${payload}.${sign(vault, payload)}`, expires: new Date(exp).toISOString() };
}

/** The token's claims when the signature is right and it has not expired; else null. */
export function checkViewToken(vault, token) {
  const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(token || ""));
  if (!m) return null;
  const want = Buffer.from(sign(vault, m[1]));
  const got = Buffer.from(m[2]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const c = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8"));
    if (typeof c.space !== "string" || !(Number(c.exp) > Date.now())) return null;
    return c;
  } catch { return null; }
}
