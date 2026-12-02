import crypto from "node:crypto";
import type { ProjectConfig } from "../core/config.js";
import { getMeta, setMeta, delMeta } from "../core/db.js";
import { redactSecrets as redactKnown, sha256, truncate } from "../core/util.js";
import { redactSecrets as redactChat } from "../notify/chatLog.js";
import { backendEnv } from "./localStack.js";

/**
 * 21 Nov: why a live sign-in failed, and whether the backend's cloud keys really are the problem. On 20 Nov the user was
 * asked for "fresh AWS keys" for every ticket – but the sign-ins had failed because an authenticator code was used twice
 * in one 30 s window (HTTP 401) and because the identity provider throttled the many throwaway sign-ups (the backend
 * answers 503 for throttling, missing settings AND expired keys alike and only logs the real cause). The keys were
 * never tested. Now:
 *   - classifySignIn: the cause, read from the answer AND the backend's own log line (quoted as evidence)
 *   - checkCloudKeys: the keys the backend will use are tested against the cloud's own "who am I" call (AWS: STS
 *     GetCallerIdentity, signed here with node:crypto) – cached 10 minutes; other clouds: "unknown" until a check is added
 * Keys are asked for only when one of these proves they are expired or invalid. No secret value is ever logged or quoted.
 */

export type SignInCause = "throttled" | "keys_expired" | "keys_invalid" | "totp_reused" | "account" | "service_down" | "signup_outdated" | "unknown";
export interface SignInClass { cause: SignInCause; evidence?: string }
export interface SignInInput { status?: number; code?: string; text?: string; backendLog?: string; /** the authenticator code was refused right after a code of the same secret was accepted */ sameWindowAsLastCode?: boolean }

/** Plain words for each cause (Teams, PR text, reasons). */
export const CAUSE_TEXT: Record<SignInCause, string> = {
  throttled: "the sign-in service is throttling (too many requests)",
  keys_expired: "the backend's cloud keys have expired",
  keys_invalid: "the backend's cloud keys are missing or not valid",
  totp_reused: "an authenticator code was used twice in one 30-second window",
  account: "the test account was refused (wrong or unknown account)",
  service_down: "the backend's sign-in service did not answer",
  signup_outdated: "the app refused the plugin's test-account sign-up as invalid (the app's sign-up form changed – a plugin problem, not yours)",
  unknown: "the reason is not clear from the backend's answer or log",
};

/** Patterns per cause – the generic error names clouds and identity services use (AWS, Azure, Google, OAuth…). Most specific first. */
const PATTERNS: [SignInCause, RegExp][] = [
  ["keys_expired", /ExpiredToken(Exception)?\b|security token included in the request is expired|\bRequestExpired\b|\b(cloud |aws |access )?credentials? (have |has )?expired\b|\bTokenRefreshRequired\b/i],
  ["keys_invalid", /UnrecognizedClient(Exception)?\b|InvalidClientTokenId|SignatureDoesNotMatch|InvalidAccessKeyId|Unable to locate credentials|NoCredentialsError|NoCredentialProviders|could not load credentials|security token included in the request is invalid|AccessDenied(Exception)?\b.{0,120}(GetCallerIdentity|sts:|AssumeRole|identity)|DefaultCredentialsError|ClientAuthenticationError|\binvalid_client\b|MissingAuthenticationToken/i],
  ["throttled", /Throttl(ing|ed)(Exception)?\b|TooManyRequests(Exception)?\b|Too Many Requests|Rate exceeded|LimitExceeded(Exception)?\b|rate[ -]?limit(ed|s)?\b|(HTTP\/?[\d.]*\s+|status[=: ]+|code[=: ]+|"\s)429\b|\bHTTP 429\b/i],
  ["totp_reused", /code (has |was )?already (been )?used|code was (already )?used before|reused (authenticator |mfa |one-time )?code|replayed? (code|otp|totp)/i],
  ["account", /NotAuthorized(Exception)?\b|UserNotFound(Exception)?\b|UsernameExists(Exception)?\b|UserNotConfirmed(Exception)?\b|invalid (email|username|user name) or password|incorrect (email|username|user name) or password|INVALID_CREDENTIALS|\binvalid credentials\b|user (does not exist|not found)|login failed \(HTTP 401/i],
  ["service_down", /ECONNREFUSED|connection refused|fetch failed|ECONNRESET|socket hang up|SERVICE_UNAVAILABLE|Bad Gateway|Gateway Time-?out|HTTP 50[234]\b/i],
];
const MFA_REFUSED = /authenticator code was not accepted|(authenticator|mfa|totp|otp|one-time) code (is |was )?(not accepted|invalid|incorrect|wrong)|CodeMismatch(Exception)?\b|invalid (mfa|totp|otp) code/i;

/** A log line or answer, safe to quote: secrets hidden, short. */
export function quoteSafe(line: string, max = 200): string {
  const hidden = redactChat(redactKnown(line))
    .replace(/\b(ASIA|AKIA)[A-Z0-9]{12,}\b/g, "[key hidden]")
    .replace(/(Credential=)[^,\s]+/gi, "$1[hidden]")
    .replace(/(Signature=)[0-9a-f]+/gi, "$1[hidden]");
  return truncate(hidden.replace(/\s+/g, " ").trim(), max);
}

/**
 * The cause of a failed sign-in: from the backend's log (the most recent line that names a cause wins – it says what the
 * backend's 503 hid), then the answer's code and text, then the HTTP status alone.
 */
export function classifySignIn(input: SignInInput): SignInClass {
  const logLines = String(input.backendLog ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-600).reverse();
  const answer = [input.code ?? "", input.text ?? ""].filter(Boolean);
  for (const [cause, re] of PATTERNS) {
    if (cause === "service_down") continue;                      // only when nothing more specific is known (below)
    const hit = logLines.find((l) => re.test(l));
    if (hit) return { cause, evidence: quoteSafe(hit) };
    const said = answer.find((a) => re.test(a));
    if (said) return { cause, evidence: quoteSafe(said) };
  }
  const refused = [...answer, ...logLines.slice(0, 50)].find((l) => MFA_REFUSED.test(l));
  if (refused) return { cause: input.sameWindowAsLastCode ? "totp_reused" : "account", evidence: quoteSafe(refused) };
  if (input.status === 429) return { cause: "throttled", evidence: quoteSafe(answer.join(" ") || "HTTP 429") };
  if (input.status === 401 || input.status === 403) return { cause: "account", evidence: quoteSafe(answer.join(" ") || `HTTP ${input.status}`) };
  const down = PATTERNS.find(([c]) => c === "service_down")![1];
  const downSaid = answer.find((a) => down.test(a)) ?? logLines.find((l) => down.test(l));
  if ((input.status && [502, 503, 504].includes(input.status)) || downSaid) return { cause: "service_down", evidence: quoteSafe(downSaid ?? `HTTP ${input.status}`) };
  // 3.3 (E2): the app's OWN sign-up refused the plugin's test account as invalid (400/409/422, a validation error): the
  // plugin's sign-up is out of date with the app's form (KAN-127: "Choose an industry"). Not "unclear", and waiting
  // won't fix it – no retry is promised for it.
  const all = answer.join(" ");
  if (((input.status && [400, 409, 422].includes(input.status)) || /VALIDATION_ERROR|ValidationError|Unprocessable|value error/i.test(all)) && /test account|sign-?up|register/i.test(all))
    return { cause: "signup_outdated", evidence: quoteSafe(all) };
  return { cause: "unknown", evidence: answer.length ? quoteSafe(answer.join(" ")) : undefined };
}

/** A wait in a retry – shortened to a few ms when AIW_FAST_RETRY is set (tests). */
export function retryDelay(ms: number): number {
  return process.env.AIW_FAST_RETRY ? Math.min(ms, 20) : ms;
}
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * When a paused item tries again by itself after a sign-in failure that time can solve (throttling, a sign-in service
 * that did not answer): 15 / 30 / 60 / 120 minutes (throttling) or 10 / 20 / 40 / 80 (service down), then no more –
 * the person decides ("resume" / "skip screenshots"). Undefined for causes waiting cannot fix.
 */
export function retryAfterFor(cause: SignInCause, attempt: number, now = Date.now()): string | undefined {
  const base = cause === "throttled" ? 15 : cause === "service_down" ? 10 : 0;
  if (!base || attempt > 3) return undefined;
  return new Date(now + base * 2 ** attempt * 60_000).toISOString();
}

// ------------------------------------------------------------------ are the keys good?

export type KeyState = "valid" | "expired" | "invalid" | "unknown";
export interface KeyCheck { state: KeyState; evidence: string; checkedAt: string; /** which check gave the answer */ check?: string }
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ status: number; text: () => Promise<string> }>;

/** One cloud's "who am I" check. Add a provider here to check another cloud's keys. */
interface KeyProvider { name: string; applies: (env: Record<string, string>) => boolean; check: (env: Record<string, string>, fetchImpl: FetchLike) => Promise<Omit<KeyCheck, "checkedAt">> }

const AWS_EXPIRED = /^(ExpiredToken|ExpiredTokenException|RequestExpired|TokenRefreshRequired)$/;
const AWS_INVALID = /^(InvalidClientTokenId|SignatureDoesNotMatch|UnrecognizedClient|UnrecognizedClientException|AccessDenied|AccessDeniedException|InvalidAccessKeyId|MissingAuthenticationToken|IncompleteSignature|AuthFailure|OptInRequired)$/;

const hmac = (key: crypto.BinaryLike, data: string) => crypto.createHmac("sha256", key).update(data, "utf8").digest();
const hex = (data: string) => crypto.createHash("sha256").update(data, "utf8").digest("hex");

/** A SigV4-signed STS GetCallerIdentity request (exported for tests – the signature is checked against AWS's documented algorithm). */
export function stsRequest(env: Record<string, string>, now = new Date()): { url: string; headers: Record<string, string>; body: string; region: string } {
  const region = env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-1";
  const host = `sts.${region}.amazonaws.com`;
  const body = "Action=GetCallerIdentity&Version=2011-06-15";
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded; charset=utf-8", host, "x-amz-date": amzDate };
  if (env.AWS_SESSION_TOKEN) headers["x-amz-security-token"] = env.AWS_SESSION_TOKEN;
  const names = Object.keys(headers).sort();
  const canonical = ["POST", "/", "", names.map((n) => `${n}:${headers[n].trim()}\n`).join(""), names.join(";"), hex(body)].join("\n");
  const scope = `${day}/${region}/sts/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, hex(canonical)].join("\n");
  const kDate = hmac(`AWS4${env.AWS_SECRET_ACCESS_KEY ?? ""}`, day);
  const signature = crypto.createHmac("sha256", hmac(hmac(hmac(kDate, region), "sts"), "aws4_request")).update(toSign, "utf8").digest("hex");
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${env.AWS_ACCESS_KEY_ID}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
  return { url: `https://${host}/`, headers, body, region };
}

const AWS: KeyProvider = {
  name: "AWS STS GetCallerIdentity",
  applies: (env) => !!env.AWS_ACCESS_KEY_ID,
  async check(env, fetchImpl) {
    if (!env.AWS_SECRET_ACCESS_KEY) return { state: "invalid", evidence: "AWS_ACCESS_KEY_ID is set but AWS_SECRET_ACCESS_KEY is missing" };
    const req = stsRequest(env);
    let status = 0; let text = "";
    try {
      const r = await fetchImpl(req.url, { method: "POST", headers: req.headers, body: req.body, signal: AbortSignal.timeout(15_000) });
      status = r.status; text = await r.text();
    } catch (e: any) { return { state: "unknown", evidence: `the identity check could not reach ${new URL(req.url).host} (${quoteSafe(String(e?.message ?? e), 120)})` }; }
    if (status < 300 && /<GetCallerIdentityResult>/.test(text)) {
      const arn = /<Arn>([^<]+)<\/Arn>/.exec(text)?.[1] ?? "";
      return { state: "valid", evidence: `the identity check answered HTTP ${status}${arn ? ` for ${quoteSafe(arn.replace(/\d{12}/, (a) => `********${a.slice(-4)}`), 120)}` : ""}` };
    }
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] ?? "";
    const message = /<Message>([^<]*)<\/Message>/.exec(text)?.[1] ?? "";
    const evidence = `the identity check answered HTTP ${status}${code ? ` ${code}` : ""}${message ? `: ${quoteSafe(message, 160)}` : ""}`;
    if (AWS_EXPIRED.test(code)) return { state: "expired", evidence };
    if (AWS_INVALID.test(code)) return { state: "invalid", evidence };
    return { state: "unknown", evidence };
  },
};
const PROVIDERS: KeyProvider[] = [AWS];

/** A short fingerprint of the keys (never the keys): a changed key set is checked again at once. */
const fingerprint = (env: Record<string, string>) => sha256(Object.keys(env).filter((k) => /KEY|SECRET|TOKEN|CREDENTIAL|CLIENT/i.test(k)).sort().map((k) => `${k}=${env[k]}`).join("\n")).slice(0, 16);

/**
 * Are the cloud keys the backend will run with (its .env + the keys saved from Teams / `aiw qa env`, exactly as
 * startBackend merges them) good? Cached 10 minutes per backend and key set. Tests inject fetchImpl; without it, tests
 * (AIW_NO_CLOUD_CHECK) never reach the network.
 */
export async function checkCloudKeys(backend: ProjectConfig, opts: { fetchImpl?: FetchLike; force?: boolean; now?: number } = {}): Promise<KeyCheck> {
  const now = opts.now ?? Date.now();
  const env = backendEnv(backend);
  const fp = fingerprint(env);
  const cacheKey = `cloudkeys.check:${backend.id}`;
  if (!opts.force) {
    try {
      const c = JSON.parse(getMeta(cacheKey) ?? "null");
      if (c && c.fp === fp && now - Date.parse(c.checkedAt) < 10 * 60_000) return { state: c.state, evidence: c.evidence, checkedAt: c.checkedAt, check: c.check };
    } catch { /* check again */ }
  }
  const checkedAt = new Date(now).toISOString();
  const expires = keysExpireAt(backend);
  let out: Omit<KeyCheck, "checkedAt">;
  const provider = PROVIDERS.find((p) => p.applies(env));
  if (expires && Date.parse(expires) <= now) out = { state: "expired", evidence: `the expiry sent with the keys (${expires}) has passed`, check: "the keys' own expiry time" };
  else if (!provider) out = { state: "unknown", evidence: "no cloud keys this plugin can check in the backend's settings", check: "none" };
  else if (!opts.fetchImpl && process.env.AIW_NO_CLOUD_CHECK) out = { state: "unknown", evidence: "cloud key checks are switched off here (AIW_NO_CLOUD_CHECK)", check: provider.name };
  else out = { ...(await provider.check(env, opts.fetchImpl ?? (fetch as unknown as FetchLike))), check: provider.name };
  const result: KeyCheck = { ...out, checkedAt };
  setMeta(cacheKey, JSON.stringify({ ...result, fp }));
  return result;
}

/** When the backend's cloud keys expire, if known: the expiry sent with them in Teams, else an *_EXPIRATION setting. */
export function keysExpireAt(backend: ProjectConfig): string | undefined {
  const saved = getMeta(`qa.keys.expireAt:${backend.id}`);
  if (saved) return saved;
  const env = backendEnv(backend);
  for (const [k, v] of Object.entries(env)) if (/(^|_)(CREDENTIALS?_)?EXPIR(ATION|Y|ES|ES_AT|ATION_TIME)$/i.test(k)) { const t = Date.parse(v); if (!Number.isNaN(t)) return new Date(t).toISOString(); }
  return undefined;
}

/**
 * Fresh keys arrived (Teams): remember when, and their expiry when the message says it (AWS_CREDENTIAL_EXPIRATION=…,
 * "expires: 2026-11-21T10:00:00Z"); the cached check is dropped so the next one tests the new keys.
 */
export function noteKeysReceived(backend: ProjectConfig, env: Record<string, string>, text = ""): void {
  setMeta(`qa.keys.received:${backend.id}`, new Date().toISOString());
  delMeta(`cloudkeys.check:${backend.id}`);
  const named = Object.entries(env).find(([k]) => /EXPIR/i.test(k))?.[1];
  const said = /\bexpir\w*\s*(?:at|on)?\s*[:=]?\s*(\d{4}-\d{2}-\d{2}[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)/i.exec(text)?.[1];
  const t = Date.parse(named ?? said ?? "");
  if (!Number.isNaN(t)) setMeta(`qa.keys.expireAt:${backend.id}`, new Date(t).toISOString());
  else delMeta(`qa.keys.expireAt:${backend.id}`);
}
