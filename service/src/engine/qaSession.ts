import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { ProjectConfig } from "../core/config.js";
import { getSecret, setSecret } from "../core/secrets.js";
import { logger } from "../core/log.js";
import { profileOf } from "./testProfile.js";
import { findPython, backendEnv } from "./localStack.js";
import { classifySignIn, retryDelay, sleep } from "./cloudKeys.js";

/**
 * A signed-in session for QA's live checks and the PR screenshots – any project, driven by its test profile:
 *   1. the saved session, while its access token is still valid
 *   2. renewed with the saved refresh token (no MFA needed)
 *   3. the demo account's login, answering MFA with the saved authenticator secret (TOTP) when the app asks
 *   4. nothing → the caller asks once in Teams and otherwise marks the work "not tested in the live local app"
 * Every new session is saved in the OS credential vault and reused until it expires. Values are never logged.
 */

export interface Session { access: string; refresh?: string; via: string }
interface Saved { access: string; refresh?: string; savedAt: string }

const key = (projectId: string) => `qa.${projectId}.session` as const;

/** Seconds until a JWT expires (undefined when it is not a JWT or has no exp). */
export function jwtSecondsLeft(token: string): number | undefined {
  const part = token.split(".")[1];
  if (!part) return undefined;
  try { const exp = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")).exp; return typeof exp === "number" ? exp - Date.now() / 1000 : undefined; } catch { return undefined; }
}

/**
 * 23 Nov: this computer's clock can be off (here 45 s fast, synced from an office domain controller) – every
 * authenticator code is then wrong and every MFA step fails ("code used twice", "incorrect or has expired").
 * Codes are made from the REAL time: the offset to an HTTPS server's Date header, measured once per 30 minutes and
 * applied when it is more than 3 s.
 */
let clockOffsetMs = 0;
let clockSyncedAt = 0;
export function trueNow(): number { return Date.now() + clockOffsetMs; }
export function clockOffset(): number { return clockOffsetMs; }
export async function syncClock(url = "https://sts.amazonaws.com/", f: typeof fetch = fetch): Promise<number> {
  if (Date.now() - clockSyncedAt < 30 * 60_000 || process.env.AIW_NO_CLOUD_CHECK) return clockOffsetMs;   // tests never call out
  try {
    const t0 = Date.now();
    const r = await f(url, { method: "HEAD", signal: AbortSignal.timeout(8000) });
    const t1 = Date.now();
    const server = Date.parse(r.headers.get("date") ?? "");
    if (Number.isFinite(server)) {
      const off = server + 500 - (t0 + t1) / 2;          // the header has whole seconds: its middle
      clockOffsetMs = Math.abs(off) > 3000 ? Math.round(off) : 0;
      if (clockOffsetMs) logger.warn("this computer's clock is off – authenticator codes use the server's time", { offsetSeconds: Math.round(clockOffsetMs / 1000) });
    }
    clockSyncedAt = Date.now();
  } catch { /* offline: the local clock is used */ }
  return clockOffsetMs;
}
/** Tests only. */
export function _setClockOffset(ms: number): void { clockOffsetMs = ms; clockSyncedAt = Date.now(); }

/** RFC 6238 one-time code (SHA-1, 30 s, 6 digits) from a base32 authenticator secret. */
export function totp(secretBase32: string, at = trueNow()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = secretBase32.replace(/[\s=-]/g, "").toUpperCase();
  let bits = "";
  for (const c of clean) { const v = alphabet.indexOf(c); if (v < 0) throw new Error("not a base32 secret"); bits += v.toString(2).padStart(5, "0"); }
  const bytes = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const h = crypto.createHmac("sha1", bytes).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, "0");
}

/** Milliseconds until the next 30-second authenticator step begins (a new code). */
export function nextTotpWindowMs(now = trueNow()): number {
  return 30_000 - (now % 30_000);
}

/**
 * When each authenticator secret last had a code ACCEPTED (in memory, by a hash of the secret – never the secret).
 * 21 Nov: the sign-up's own MFA step and the first sign-in ran in the same 30 s window; the backend refuses a code it
 * has just seen (401 "the authenticator code was not accepted") and the user was asked for new cloud keys.
 */
const codeUsedAt = new Map<string, number>();
const secretId = (secret: string) => crypto.createHash("sha256").update(secret.replace(/\s/g, "").toUpperCase()).digest("hex").slice(0, 16);
export function noteTotpUsed(secret: string, at = trueNow()): void { codeUsedAt.set(secretId(secret), at); }
/** The code of `secret` at `now` is the one already accepted (same 30 s step). */
export function sameTotpWindow(secret: string, now = trueNow()): boolean {
  const last = codeUsedAt.get(secretId(secret));
  return last !== undefined && Math.floor(last / 30_000) === Math.floor(now / 30_000);
}
/** A code of `secret` was accepted within the last 90 s – a refusal now is most likely the same code seen twice. */
function recentlyUsed(secret: string, now = trueNow()): boolean {
  const last = codeUsedAt.get(secretId(secret));
  return last !== undefined && now - last < 90_000;
}
/** Wait for a fresh code when this secret's current one was already accepted (at most 31 s). */
export async function freshTotp(secret: string): Promise<string> {
  if (sameTotpWindow(secret)) await sleep(retryDelay(Math.min(nextTotpWindowMs() + 500, 31_000)));
  return totp(secret);
}

export function saveSession(projectId: string, access: string, refresh?: string): void {
  setSecret(key(projectId), JSON.stringify({ access, refresh, savedAt: new Date().toISOString() } satisfies Saved));
}
function savedSession(projectId: string): Saved | undefined {
  try { const s = JSON.parse(getSecret(key(projectId)) ?? "null"); return s?.access ? s : undefined; } catch { return undefined; }
}

/** "access" or "access refresh" or JSON {access_token, refresh_token} → the pair. */
export function parseTokenInput(text: string): { access: string; refresh?: string } | undefined {
  const t = text.trim();
  try { const j = JSON.parse(t); const p = findTokens(j, []); if (p.access) return { access: p.access, refresh: p.refresh }; } catch { /* not JSON */ }
  const parts = t.split(/\s+/).filter((x) => x.length > 20);
  return parts[0] ? { access: parts[0], refresh: parts[1] } : undefined;
}

/** Tokens in a JSON body (any depth) or Set-Cookie headers. */
function findTokens(body: any, cookies: string[], names: { access?: string; refresh?: string } = {}): { access?: string; refresh?: string; mfa?: string } {
  const out: { access?: string; refresh?: string; mfa?: string } = {};
  const walk = (o: any) => {
    if (!o || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === "string") {
        if (!out.access && /^(access_?token|accessToken|token|jwt)$/i.test(k)) out.access = v;
        else if (!out.refresh && /^(refresh_?token|refreshToken)$/i.test(k)) out.refresh = v;
        else if (!out.mfa && /mfa.*token|challenge.*token|session$/i.test(k)) out.mfa = v;
      } else walk(v);
    }
  };
  walk(body);
  for (const c of cookies) {
    const m = /^([^=]+)=([^;]+)/.exec(c);
    if (!m) continue;
    if (!out.access && (m[1] === names.access || /access/i.test(m[1]))) out.access = m[2];
    if (!out.refresh && (m[1] === names.refresh || /refresh/i.test(m[1]))) out.refresh = m[2];
  }
  return out;
}

async function post(url: string, body: unknown): Promise<{ status: number; json: any; cookies: string[] }> {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  let json: any = undefined;
  try { json = await r.json(); } catch { /* not JSON */ }
  const cookies = typeof (r.headers as any).getSetCookie === "function" ? (r.headers as any).getSetCookie() : (r.headers.get("set-cookie") ?? "").split(/,(?=\s*\w+=)/);
  return { status: r.status, json, cookies };
}

/**
 * A usable session against `api` (the running backend's API base URL). `frontend` holds the saved session / account;
 * `backend` is the repository whose profile describes the auth endpoints.
 */
/**
 * opts.fresh: sign in anew with the account (password + authenticator code) instead of reusing a saved session or its
 * refresh token. 20 Nov: two capture runs shared one saved refresh token; the backend's token-reuse protection
 * revoked every session of the account and every call answered 401. opts.totp: an authenticator secret held in memory
 * (an account made for a temporary database is never saved).
 */
/**
 * 21 Nov: a failure also says the last answer's HTTP status and error code, and whether a code of the same authenticator
 * secret had just been accepted – so the caller can tell throttling, expired keys, a reused code and a refused account
 * apart (classifySignIn) instead of reading one sentence.
 */
export interface SignInFailure { reason: string; status?: number; code?: string; sameWindow?: boolean }
const errorCode = (j: any): string | undefined => {
  const c = j?.error?.code ?? j?.code ?? j?.detail?.code ?? j?.error_code ?? (typeof j?.error === "string" ? j.error : undefined) ?? j?.__type;
  return c === undefined || c === null ? undefined : String(c).slice(0, 80);
};

export async function getSession(frontend: ProjectConfig, backend: ProjectConfig, api: string, account?: { email: string; password: string }, opts: { fresh?: boolean; totp?: string } = {}): Promise<Session | SignInFailure> {
  await syncClock();   // 23 Nov: authenticator codes from the real time, not this computer's clock
  const auth = profileOf(backend).login;
  const names = { access: auth.accessCookie || undefined, refresh: auth.refreshCookie || undefined };
  const reasons: string[] = [];
  const last: { status?: number; code?: string; sameWindow?: boolean } = {};
  // 1) the saved session
  const saved = opts.fresh && account ? undefined : savedSession(frontend.id);
  if (saved) {
    const left = jwtSecondsLeft(saved.access);
    if (left === undefined || left > 300) return { access: saved.access, refresh: saved.refresh, via: "the saved session" };
    // 2) renew it (no MFA)
    if (saved.refresh && auth.refreshPath) {
      try {
        const r = await post(`${api}${auth.refreshPath}`, { refresh_token: saved.refresh });
        const t = findTokens(r.json, r.cookies, names);
        if (r.status < 300 && t.access) { saveSession(frontend.id, t.access, t.refresh ?? saved.refresh); return { access: t.access, refresh: t.refresh ?? saved.refresh, via: "the saved session, renewed" }; }
        reasons.push(`renewing the saved session failed (HTTP ${r.status})`);
        Object.assign(last, { status: r.status, code: errorCode(r.json) });
      } catch (e: any) { reasons.push(`renewing the saved session failed (${e.message})`); }
    } else reasons.push("the saved session has expired");
  }
  // 3) the demo account (+ authenticator code when the app asks for MFA)
  if (account && auth.path) {
    try {
      const r = await post(`${api}${auth.path}`, { email: account.email, password: account.password });
      const t = findTokens(r.json, r.cookies, names);
      if (r.status < 300 && t.access) { if (!opts.fresh) saveSession(frontend.id, t.access, t.refresh); return { access: t.access, refresh: t.refresh, via: "the demo account" }; }
      if (r.status < 300 && t.mfa) {
        const secret = opts.totp ?? getSecret(`qa.${frontend.id}.totp`);
        if (!secret) reasons.push("the demo account needs an authenticator code (save its authenticator secret with `aiw qa account <project> <email> --totp`)");
        else if (!auth.mfaPath) reasons.push("the app asks for MFA but the profile has no MFA path (set qa.profile.login.mfaPath)");
        else {
          // never the code the backend has just accepted (same 30 s window): wait for the next one first
          const code = await freshTotp(secret);
          const v = await post(`${api}${auth.mfaPath}`, { [auth.mfaTokenField || "mfa_token"]: t.mfa, [auth.mfaCodeField || "code"]: code });
          const s = findTokens(v.json, v.cookies, names);
          if (v.status < 300 && s.access) { noteTotpUsed(secret); if (!opts.fresh) saveSession(frontend.id, s.access, s.refresh); return { access: s.access, refresh: s.refresh, via: "the demo account with its authenticator code" }; }
          reasons.push(`the authenticator code was not accepted (HTTP ${v.status}${errorCode(v.json) ? ` ${errorCode(v.json)}` : ""})`);
          Object.assign(last, { status: v.status, code: errorCode(v.json), sameWindow: recentlyUsed(secret) });
        }
      } else if (r.status >= 300) {
        reasons.push(`the demo login failed (HTTP ${r.status}${r.json?.error?.code ? ` ${r.json.error.code}` : r.json?.detail ? ` ${String(r.json.detail).slice(0, 80)}` : ""})`);
        Object.assign(last, { status: r.status, code: errorCode(r.json) });
      }
    } catch (e: any) { reasons.push(`the demo login failed (${e.message})`); }
  } else if (!saved) reasons.push("no saved session and no demo account");
  logger.info("qa session not available", { project: frontend.id, reasons });
  return { reason: reasons.join("; "), ...(last.status !== undefined ? { status: last.status } : {}), ...(last.code ? { code: last.code } : {}), ...(last.sameWindow ? { sameWindow: true } : {}) };
}

// ------------------------------------------------------------------ the plugin's own test account (19 Nov)

/**
 * The plugin makes its OWN test account instead of asking for one (19 Nov: "create a mock email and password, ask the
 * user only for the cloud keys"). Nothing about one app is built in – everything is read from the running backend:
 *   1. its API description (OpenAPI: /openapi.json, /v3/api-docs, /api-json…) names the sign-up, login and
 *      authenticator-setup endpoints and the fields sign-up REQUIRES – each filled with a fitting test value
 *      (an address that can never receive mail, a strong random password, "qa-demo" names, the first allowed choice…);
 *      a refused sign-up that names missing fields gets them added once
 *   2. when sign-up needs proof that the email was verified, the backend's OWN function that issues that proof is found
 *      in its code and run in its own runtime (no email is sent; the app is not changed or bypassed). A profile can name
 *      a command instead: qa.profile.login.proofCommand ("none" = no proof).
 *   3. sign up → log in → authenticator setup (the plugin keeps the secret and answers MFA itself) → signed in.
 * Email, password, authenticator secret and session go to the OS credential vault; nothing is logged.
 */
export async function createDemoAccount(frontend: ProjectConfig, backend: ProjectConfig, api: string, opts: { keep?: boolean; /** the folder the running backend's code is in (default: the project's folder) */ codeDir?: string } = {}): Promise<(Session & { made?: { email: string; password: string; totp?: string } }) | SignInFailure> {
  // 3.2.1 (KAN-127): the code that RUNS – the screenshots' backend runs from its own copy at the commit under test, while
  // the project's folder may sit on an old branch without the fields the running sign-up checks
  const codeDir = opts.codeDir && fs.existsSync(opts.codeDir) ? opts.codeDir : backend.local.path;
  await syncClock();
  // keep=false: an account for a TEMPORARY database – used for this run only, never replacing the saved one (20 Nov)
  const keep = opts.keep !== false;
  const put = (k: `qa.${string}`, v: string) => { if (keep) setSecret(k, v); };
  const auth = profileOf(backend).login;
  const names = { access: auth.accessCookie || undefined, refresh: auth.refreshCookie || undefined };
  const origin = new URL(api).origin;
  const flow = await signUpFlow(origin, api, auth);
  const email = `qa-demo-aiw-${crypto.randomBytes(4).toString("hex")}@example.com`;
  const password = `Qa-${crypto.randomBytes(9).toString("base64url")}9!a`;
  const proof = flow.proofField !== undefined || !flow.fromSpec ? emailProof(backend, email, codeDir) : {};
  if ("reason" in proof) return proof;
  const msg = (r: { status: number; json: any }) => `HTTP ${r.status}${r.json?.error?.code ? ` ${r.json.error.code}` : ""}${r.json?.error?.message ? ` – ${String(r.json.error.message).slice(0, 120)}` : r.json?.detail ? ` – ${String(typeof r.json.detail === "string" ? r.json.detail : JSON.stringify(r.json.detail)).slice(0, 160)}` : ""}`;
  try {
    let body = flow.body(email, password, proof.token);
    let reg = await post(flow.register, body);
    // the backend says which fields are missing or wrong (422): fill those once and try again. 3.2.1: a field whose
    // allowed values only the backend's code lists (a validator over a constant) gets the first of them
    const asked = reg.status === 422 ? missingFields(reg.json) : [];
    if (asked.length) {
      const files = profileOf(backend).language === "python" ? pythonFiles(codeDir) : [];
      for (const f of asked) {
        const choices = files.length ? choicesInCode(codeDir, f, files) : [];
        if (choices.length) body = { ...body, [f]: choices[0] };
        else if (body[f] === undefined || body[f] === null) body = { ...body, [f]: guessValue(f, {}, { email, password, proof: proof.token }) };
      }
      reg = await post(flow.register, body);
    }
    // 21 Nov: the answer's status and code go back with the reason, so the caller classifies the cause (throttled, keys…)
    const fail = (what: string, r: { status: number; json: any }): SignInFailure => ({ reason: `${what} (${msg(r)})${cloudHint(r)}`, status: r.status, ...(errorCode(r.json) ? { code: errorCode(r.json) } : {}) });
    if (reg.status >= 300) return fail("creating the test account failed", reg);
    // saved at once: a failed MFA step below can be finished at the next sign-in
    put(`qa.${frontend.id}.email`, email);
    put(`qa.${frontend.id}.password`, password);
    const login = await post(flow.login, { email, password });
    const challenge = findTokens(login.json, login.cookies, names);
    if (login.status >= 300) return fail("the new test account could not sign in", login);
    if (challenge.access && !challenge.mfa) { if (keep) saveSession(frontend.id, challenge.access, challenge.refresh); return { access: challenge.access, refresh: challenge.refresh, via: "the plugin's own test account (just created)", made: { email, password } }; }
    if (!challenge.mfa) return { reason: `the new test account signed in but got no session and no MFA step (${msg(login)})` };
    const field = auth.mfaTokenField || "mfa_token";
    const s1 = await post(flow.setup, { [field]: challenge.mfa });
    const secret = String(s1.json?.data?.secret ?? s1.json?.secret ?? /secret=([A-Z2-7]+)/i.exec(JSON.stringify(s1.json ?? {}))?.[1] ?? "");
    const next = findTokens(s1.json, s1.cookies, names).mfa ?? challenge.mfa;
    if (s1.status >= 300 || !secret) return fail("authenticator setup failed", s1);
    const totpSecret = secret.replace(/\s/g, "").toUpperCase();
    put(`qa.${frontend.id}.totp`, totpSecret);
    const s2 = await post(flow.setupVerify, { [field]: next, [auth.mfaCodeField || "code"]: totp(secret) });
    const t = findTokens(s2.json, s2.cookies, names);
    if (s2.status >= 300 || !t.access) return fail("finishing the authenticator setup failed", s2);
    noteTotpUsed(totpSecret);                                    // the next sign-in waits for a new code (21 Nov)
    if (keep) saveSession(frontend.id, t.access, t.refresh);
    logger.info("qa test account created", { project: frontend.id, fromSpec: flow.fromSpec, kept: keep });
    return { access: t.access, refresh: t.refresh, via: "the plugin's own test account (just created)", made: { email, password, totp: totpSecret } };
  } catch (e: any) { return { reason: `creating the test account failed (${e.message})` }; }
}

export interface SignUpFlow { register: string; login: string; setup: string; setupVerify: string; body: (email: string, password: string, proof?: string) => Record<string, unknown>; proofField?: string; fromSpec: boolean }
type LoginProfile = ReturnType<typeof profileOf>["login"];

/** Where an app's OpenAPI description usually is (FastAPI, Spring, NestJS, Express swagger…). */
const SPEC_PATHS = ["/openapi.json", "/v3/api-docs", "/api-json", "/swagger.json", "/docs/openapi.json", "/api/openapi.json", "/api/docs-json"];

/** The sign-up flow of the running backend, read from its API description; the profile's paths / common defaults otherwise. */
export async function signUpFlow(origin: string, api: string, auth: LoginProfile): Promise<SignUpFlow> {
  const fallback: SignUpFlow = {
    register: `${api}${auth.registerPath || "/auth/register"}`, login: `${api}${auth.path || "/auth/login"}`,
    setup: `${api}${auth.mfaSetupPath || "/auth/mfa/setup"}`, setupVerify: `${api}${auth.mfaSetupVerifyPath || "/auth/mfa/setup/verify"}`,
    body: (email, password, proof) => ({ email, password, ...(proof ? { email_verification_token: proof } : {}) }), fromSpec: false,
  };
  for (const p of [...new Set([...SPEC_PATHS.map((x) => `${origin}${x}`), ...SPEC_PATHS.map((x) => `${api}${x}`)])]) {
    try {
      const r = await fetch(p, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
      if (!r.ok) continue;
      const j = await r.json();
      if (j?.paths) return flowFromSpec(j, origin, auth, fallback);
    } catch { /* next place */ }
  }
  return fallback;
}

/** The flow from an OpenAPI document (exported for tests). Paths in the document are full paths from the origin. */
export function flowFromSpec(spec: any, origin: string, auth: LoginProfile, fallback: SignUpFlow): SignUpFlow {
  const posts = Object.entries(spec.paths ?? {}).filter(([, ops]: any) => ops?.post).map(([p, ops]: any) => ({ path: p as string, op: ops.post }));
  const forPeople = (p: string) => !/(supplier|vendor|admin|invite|partner|staff)/i.test(p);
  const pick = (re: RegExp) => posts.filter((x) => re.test(x.path) && forPeople(x.path)).sort((a, b) => a.path.length - b.path.length)[0];
  const at = (p: { path: string } | undefined, f: string) => (p ? `${origin}${p.path}` : f);
  const reg = pick(/\/(register|sign-?up)\/?$/i);
  const login = (auth.path ? posts.find((x) => x.path.endsWith(auth.path)) : undefined) ?? pick(/\/(log-?in|sign-?in)\/?$/i);
  const setup = pick(/(mfa|totp|2fa|otp).*\/setup\/?$/i);
  const setupVerify = pick(/(mfa|totp|2fa|otp).*\/setup\/(verify|confirm)\/?$/i);
  const schema = reg ? resolveSchema(spec, reg.op.requestBody?.content?.["application/json"]?.schema) : undefined;
  const props: Record<string, any> = schema?.properties ?? {};
  const required: string[] = schema?.required ?? [];
  const proofField = Object.keys(props).find((k) => PROOF_FIELD.test(k));
  const fields = [...new Set([...required, ...Object.keys(props).filter((k) => /e-?mail|password/i.test(k))])];
  return {
    register: at(reg, fallback.register), login: at(login, fallback.login), setup: at(setup, fallback.setup), setupVerify: at(setupVerify, fallback.setupVerify),
    proofField, fromSpec: !!reg,
    body: reg ? (email, password, proof) => {
      const out: Record<string, unknown> = {};
      for (const k of fields) {
        const v = guessValue(k, resolveSchema(spec, props[k]) ?? {}, { email, password, proof });
        if (v !== undefined) out[k] = v;
      }
      if (proofField && proof) out[proofField] = proof;
      return out;
    } : fallback.body,
  };
}

const PROOF_FIELD = /(verif|proof).*token|token.*(verif|proof)|email.*proof/i;

/** $ref / allOf / anyOf resolved. */
function resolveSchema(spec: any, s: any, depth = 0): any {
  if (!s || depth > 6) return s;
  if (s.$ref) return resolveSchema(spec, String(s.$ref).replace(/^#\//, "").split("/").reduce((o: any, k: string) => o?.[k], spec), depth + 1);
  if (s.allOf) return s.allOf.map((x: any) => resolveSchema(spec, x, depth + 1)).reduce((a: any, b: any) => ({ ...a, ...b, properties: { ...(a?.properties ?? {}), ...(b?.properties ?? {}) }, required: [...(a?.required ?? []), ...(b?.required ?? [])] }), {});
  if (s.anyOf || s.oneOf) { const xs = s.anyOf ?? s.oneOf; return resolveSchema(spec, xs.find((y: any) => y && y.type !== "null") ?? xs[0], depth + 1); }
  return s;
}

/** A test value for a sign-up field, from its name and schema – clearly test data, never a real person's. */
export function guessValue(name: string, s: any, v: { email: string; password: string; proof?: string }): unknown {
  const n = name.toLowerCase();
  if (PROOF_FIELD.test(name)) return v.proof;
  if (/e-?mail/.test(n) || s.format === "email") return v.email;
  if (/password|passwd/.test(n)) return v.password;
  if (Array.isArray(s.enum) && s.enum.length) return s.enum.find((e: unknown) => /^(buyer|user|customer|member|individual|standard)$/i.test(String(e))) ?? s.enum[0];
  if (s.default !== undefined && s.default !== null) return s.default;
  if (s.type === "boolean") return /terms|accept|agree|consent|privacy/.test(n);
  if (s.type === "integer" || s.type === "number") return typeof s.minimum === "number" ? s.minimum : 1;
  if (s.type === "array") return [];
  if (/phone|mobile/.test(n)) return "+15550000000";
  if (/website|url|domain/.test(n)) return "https://example.com";
  if (/country/.test(n)) return "US";
  if (/city/.test(n)) return "Test City";
  if (/company|organi[sz]ation|business|^org(_|$|name|id)/.test(n)) return "qa-demo company";
  if (/first.?name/.test(n)) return "QA";
  if (/last.?name|surname/.test(n)) return "Demo";
  if (/name/.test(n)) return "QA Demo";   // 23 Nov: never an AI / plugin name – it shows in PR screenshots
  return "qa-demo".padEnd(Math.max(7, typeof s.minLength === "number" ? s.minLength : 0), "x");
}

/** Field names a refused sign-up (422) says are missing or wrong – pydantic `detail[].loc`, `error.details`, `errors[].field`. */
export function missingFields(json: any): string[] {
  const out = new Set<string>();
  for (const d of Array.isArray(json?.detail) ? json.detail : []) { const loc = d?.loc; if (Array.isArray(loc) && loc.length) out.add(String(loc[loc.length - 1])); }
  const det = json?.error?.details;
  if (det && typeof det === "object" && !Array.isArray(det)) for (const k of Object.keys(det)) if (!/^(errors?|reason|message|code)$/i.test(k)) out.add(k);
  const list = Array.isArray(det?.errors) ? det.errors : Array.isArray(json?.errors) ? json.errors : [];
  for (const e of list) { const f = e?.field ?? e?.path ?? (Array.isArray(e?.loc) ? e.loc[e.loc.length - 1] : undefined); if (f) out.add(String(Array.isArray(f) ? f[f.length - 1] : f)); }
  // the field only named in the message text: "body -> company_name: Value error, …" / "body.company_name: …"
  for (const text of [json?.error?.message, typeof json?.detail === "string" ? json.detail : undefined, json?.message].filter((x): x is string => typeof x === "string")) {
    for (const m of text.matchAll(/\bbody\s*(?:->|\.)\s*((?:[A-Za-z_]\w*\s*(?:->|\.)\s*)*[A-Za-z_]\w*)/g)) out.add(m[1].split(/\s*(?:->|\.)\s*/).pop()!);
  }
  return [...out].filter((f) => !/^(body|query|path)$/i.test(f));
}

/**
 * A failure whose own words say the backend's cloud keys are missing, invalid or expired. 21 Nov: a 503 /
 * AUTH_SERVICE_UNAVAILABLE alone no longer counts – the backend gives that answer for throttling and missing settings
 * too; the cause is read by classifySignIn (with the backend's log) and the keys are checked before anyone is asked.
 */
export function cloudKeysProblem(text: string): boolean {
  return /^keys_/.test(classifySignIn({ text }).cause);
}
function cloudHint(r: { status: number; json: any }): string {
  return cloudKeysProblem(`HTTP ${r.status} ${JSON.stringify(r.json ?? {})}`) ? " – the backend's cloud keys for its sign-in service look missing or expired" : "";
}

/** Folders never searched for the proof function (installed packages, tests, build output, migrations). */
const SKIP_DIRS = /^(\.venv[^/]*|venv|env|node_modules|tests?|__pycache__|dist|build|site-packages|migrations|alembic)$/i;

/** The backend's own Python files (installed packages, tests, build output and migrations left out). */
function pythonFiles(repo: string): string[] {
  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 7 || files.length > 4000) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) { if (!SKIP_DIRS.test(e.name) && !e.name.startsWith(".")) walk(path.join(dir, e.name), depth + 1); }
      else if (e.name.endsWith(".py")) files.push(path.join(dir, e.name));
    }
  };
  walk(repo, 0);
  return files;
}

/**
 * 3.2.1 (KAN-127, 2 Dec): the values a sign-up field accepts when only the backend's CODE lists them – a validator that
 * checks against a constant (e.g. `industry` against `BUYER_INDUSTRIES = ("manufacturing", …)`), which the API
 * description does not show as an enum. A module-level constant whose name holds the field's words (singular or plural,
 * any prefix) and whose value is a literal list / tuple / set of strings. Read from the source text – nothing is run.
 */
export function choicesInCode(repo: string, field: string, files: string[] = pythonFiles(repo)): string[] {
  const words = field.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length) return [];
  const last = words[words.length - 1];
  const forms = [last, `${last}s`, `${last}es`, last.replace(/y$/, "ies")];
  const head = words.slice(0, -1).join("_");
  // NAME [: type] = ( … ) / [ … ] / { … } / frozenset(( … ))
  const CONST = /^([A-Z][A-Z0-9_]*)\s*(?::[^=\n]+)?=\s*(?:frozenset|set|tuple|list)?\s*\(?\s*([([{])/gm;
  const hits: { name: string; values: string[] }[] = [];
  for (const f of files) {
    let src = "";
    try { src = fs.readFileSync(f, "utf8"); } catch { continue; }
    for (const m of src.matchAll(CONST)) {
      const name = m[1].toLowerCase();
      if (!forms.some((x) => name === (head ? `${head}_${x}` : x) || name.endsWith(`_${head ? `${head}_` : ""}${x}`))) continue;
      const open = m.index! + m[0].length - 1;
      const close = { "(": ")", "[": "]", "{": "}" }[m[2] as "(" | "[" | "{"];
      const end = src.indexOf(close, open);
      if (end < 0) continue;
      const body = src.slice(open + 1, end);
      const values = [...body.matchAll(/(["'])((?:(?!\1)[^\\\n])*)\1/g)].map((v) => v[2]);
      // only a plain list of strings (anything else in it – names, calls – means it is not a list of choices)
      if (values.length && !body.replace(/(["'])(?:(?!\1)[^\\\n])*\1/g, "").replace(/#.*$/gm, "").replace(/[\s,]/g, "")) hits.push({ name, values });
    }
  }
  // the shortest name is the closest match (INDUSTRIES before BUYER_INDUSTRIES_LEGACY)
  return hits.sort((a, b) => a.name.length - b.name.length)[0]?.values ?? [];
}

/**
 * The backend's own function that issues "this email was verified" proof, found in its code: a Python function whose
 * name says email/verification + token/proof and that takes the address – e.g. create_email_verified_token(email).
 */
export function findProofFunction(repo: string): { module: string; fn: string } | undefined {
  const files = pythonFiles(repo);
  const DEF = /^def\s+((?:create|issue|make|generate|mint|sign)_\w*(?:email|verif)\w*(?:token|proof)\w*|(?:create|issue|make|generate|mint)_\w*(?:token|proof)\w*(?:email|verif)\w*)\s*\(\s*(\w+)\s*(?::\s*str)?\s*\)/gm;
  const hits: { module: string; fn: string; score: number }[] = [];
  for (const f of files) {
    let src = "";
    try { src = fs.readFileSync(f, "utf8"); } catch { continue; }
    for (const m of src.matchAll(DEF)) {
      if (!/email|addr|raw|value|subject/i.test(m[2])) continue;
      const rel = path.relative(repo, f).replace(/\\/g, "/").replace(/\.py$/, "").replace(/\/__init__$/, "");
      hits.push({ module: rel.split("/").join("."), fn: m[1], score: (/verified/.test(m[1]) ? 2 : 0) + (/security|token|auth/.test(rel) ? 1 : 0) });
    }
  }
  return hits.sort((a, b) => b.score - a.score)[0];
}

/**
 * The backend's own "this email was verified" proof, made in its own runtime with its own settings (.env + the keys saved
 * from Teams). The function is found in the code (findProofFunction); `qa.profile.login.proofCommand` overrides it
 * ({email} is replaced; "none" = sign-up needs no proof).
 */
function emailProof(backend: ProjectConfig, email: string, codeDir = backend.local.path): { token?: string } | { reason: string } {
  const prof = profileOf(backend);
  const custom = prof.login.proofCommand;
  if (custom === "none") return {};
  const repo = codeDir;
  const env = { ...process.env, ...backendEnv(backend), PYTHONPATH: repo, AIW_EMAIL: email };
  if (custom) {
    const r = spawnSync(custom.replace(/\{email\}/g, email), { cwd: repo, env, shell: true, encoding: "utf8", timeout: 60_000, windowsHide: true });
    const tok = (r.stdout ?? "").trim().split(/\s+/).pop();
    return r.status === 0 && tok ? { token: tok } : { reason: `the email proof command failed: ${(r.stderr ?? "").trim().split("\n").pop() ?? r.status}` };
  }
  if (prof.language !== "python") return {};                        // other stacks: set proofCommand when sign-up needs one
  const found = findProofFunction(repo);
  if (!found) return {};                                             // sign-up may need no proof; the backend says so if it does
  const py = findPython(repo);
  if (!py) return { reason: "no working Python for the backend (needed to create the test account)" };
  const code = `import os,importlib\nf=getattr(importlib.import_module(${JSON.stringify(found.module)}),${JSON.stringify(found.fn)})\nprint(f(os.environ['AIW_EMAIL'].lower()))`;
  const r = spawnSync(py, ["-c", code], { cwd: repo, env, encoding: "utf8", timeout: 60_000, windowsHide: true });
  const out = (r.stdout ?? "").trim().split(/\s+/).pop() ?? "";
  if (r.status !== 0 || !out) return { reason: `making the email proof with ${found.module}.${found.fn} failed: ${(r.stderr ?? "").trim().split("\n").pop()}` };
  return { token: out };
}
