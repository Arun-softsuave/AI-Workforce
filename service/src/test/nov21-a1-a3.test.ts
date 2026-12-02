import { makeRepo, sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { saveSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, getProject, type Settings } from "../core/config.js";
import { createTask, getTask, transition, mergeData, type Task } from "../engine/tasks.js";
import { db } from "../core/db.js";
import { setSecret } from "../core/secrets.js";

// 21 Nov (from 20 Nov's incidents): the user was asked for "fresh AWS keys" for every ticket, while the sign-ins had
// failed because an authenticator code was used twice in one window and because the identity provider throttled; the
// keys were never tested, the backend's log was thrown away before anyone read it, and stub pictures went into a PR as
// if they showed the live app.

const src = (rel: string) => fs.readFileSync(fileURLToPath(new URL(`../../src/${rel.replace(/\.js$/, ".ts")}`, import.meta.url)), "utf8");
saveSettings({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as Settings);

const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const TOKEN = "IQoJb3JpZ2luX2VjEXAMPLEsessionTOKENvalue0123456789";
const AKID = "ASIAEXAMPLEKEYID1234";

/** A paired frontend + backend (any product – names are made up); the backend's .env holds cloud keys. */
function pair(id: string, envText = `AWS_ACCESS_KEY_ID=${AKID}\nAWS_SECRET_ACCESS_KEY=${SECRET}\nAWS_SESSION_TOKEN=${TOKEN}\nAWS_REGION=eu-west-3\n`) {
  const be = fs.mkdtempSync(path.join(os.tmpdir(), `aiw-${id}-be-`));
  const fe = fs.mkdtempSync(path.join(os.tmpdir(), `aiw-${id}-fe-`));
  fs.writeFileSync(path.join(be, ".env"), envText);
  const backend = normaliseProject({ id: `${id}-be`, group: `${id}-g`, local: { path: be }, roles: ["backend-developer"], qa: { profile: { role: "backend", start: "node server.js" } } } as any);
  const frontend = normaliseProject({ id: `${id}-fe`, group: `${id}-g`, local: { path: fe }, roles: ["frontend-developer"], qa: { profile: { role: "frontend" } } } as any);
  upsertProject(backend); upsertProject(frontend);
  return { backend: getProject(backend.id)!, frontend: getProject(frontend.id)! };
}

const stsOk = `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:sts::123456789012:assumed-role/dev/someone</Arn><UserId>X</UserId><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`;
const stsErr = (code: string, msg: string) => `<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><Error><Type>Sender</Type><Code>${code}</Code><Message>${msg}</Message></Error><RequestId>r</RequestId></ErrorResponse>`;
const fakeFetch = (status: number, body: string, seen?: any[]) => async (url: string, init: any) => { seen?.push({ url, init }); return { status, text: async () => body }; };

test("1: a failed sign-in is classified by its cause – the backend's own log line beats the generic 503", async () => {
  const { classifySignIn } = await import("../engine/cloudKeys.js");
  const hidden503 = { status: 503, code: "AUTH_SERVICE_UNAVAILABLE", text: "the demo login failed (HTTP 503 AUTH_SERVICE_UNAVAILABLE)" };
  const expired = classifySignIn({ ...hidden503, backendLog: "INFO start\nbotocore.exceptions.ClientError: An error occurred (ExpiredTokenException) when calling the InitiateAuth operation: The security token included in the request is expired\nINFO 503" });
  assert.equal(expired.cause, "keys_expired");
  assert.match(expired.evidence!, /ExpiredTokenException/);
  assert.equal(classifySignIn({ ...hidden503, backendLog: "ERROR auth: TooManyRequestsException: Rate exceeded" }).cause, "throttled");
  assert.equal(classifySignIn({ ...hidden503, backendLog: "ERROR UnrecognizedClientException: The security token included in the request is invalid." }).cause, "keys_invalid");
  assert.equal(classifySignIn({ ...hidden503, backendLog: "botocore.exceptions.NoCredentialsError: Unable to locate credentials" }).cause, "keys_invalid");
  assert.equal(classifySignIn(hidden503).cause, "service_down", "nothing more specific: the sign-in service did not answer");
  assert.equal(classifySignIn({ text: "the demo login failed (fetch failed)" }).cause, "service_down");
  // other clouds and plain HTTP – nothing here is one vendor's
  assert.equal(classifySignIn({ status: 500, backendLog: "azure.core.exceptions.ClientAuthenticationError: AADSTS7000215: Invalid client secret provided." }).cause, "keys_invalid");
  assert.equal(classifySignIn({ status: 500, backendLog: "google.auth.exceptions.DefaultCredentialsError: Could not automatically determine credentials." }).cause, "keys_invalid");
  assert.equal(classifySignIn({ status: 429, text: "the demo login failed (HTTP 429)" }).cause, "throttled");
  assert.equal(classifySignIn({ status: 500, backendLog: '127.0.0.1 - "POST /oauth/token HTTP/1.1" 429 Too Many Requests' }).cause, "throttled");
  // an authenticator code refused right after one was accepted = the same code twice; otherwise the account / secret
  const mfa = { status: 401, text: "the authenticator code was not accepted (HTTP 401)" };
  assert.equal(classifySignIn({ ...mfa, sameWindowAsLastCode: true }).cause, "totp_reused");
  assert.equal(classifySignIn(mfa).cause, "account");
  assert.equal(classifySignIn({ status: 400, text: "MFA failed: code already used" }).cause, "totp_reused");
  assert.equal(classifySignIn({ status: 400, backendLog: "ERROR UserNotFoundException: User does not exist." }).cause, "account");
  assert.equal(classifySignIn({ status: 401, text: "the demo login failed (HTTP 401)" }).cause, "account");
  assert.equal(classifySignIn({ text: "something odd" }).cause, "unknown");
  // the evidence never carries a secret
  const leak = classifySignIn({ backendLog: `ERROR ExpiredToken while using AWS_SECRET_ACCESS_KEY=${SECRET} and ${AKID} Bearer abcdefghijklmnopqrstuvwxyz` });
  assert.equal(leak.cause, "keys_expired");
  for (const v of [SECRET, AKID, "abcdefghijklmnopqrstuvwxyz"]) assert.ok(!leak.evidence!.includes(v), `${v} hidden`);
  assert.ok(classifySignIn({ backendLog: `ERROR ThrottlingException ${"x".repeat(500)}` }).evidence!.length <= 200, "short");
});

test("2: the cloud keys are checked with the cloud's own identity call (signed here, injected in tests) – valid, expired, invalid, unknown", async () => {
  const { checkCloudKeys } = await import("../engine/cloudKeys.js");
  const { backend } = pair("keys");
  const seen: any[] = [];
  const ok = await checkCloudKeys(backend, { fetchImpl: fakeFetch(200, stsOk, seen), force: true });
  assert.equal(ok.state, "valid");
  assert.match(ok.evidence, /HTTP 200/);
  assert.ok(!ok.evidence.includes("123456789012"), "the account number is shortened");
  const req = seen[0];
  assert.equal(req.url, "https://sts.eu-west-3.amazonaws.com/", "the region from the backend's settings");
  assert.equal(req.init.body, "Action=GetCallerIdentity&Version=2011-06-15");
  assert.match(req.init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=ASIAEXAMPLEKEYID1234\/\d{8}\/eu-west-3\/sts\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
  assert.equal(req.init.headers["x-amz-security-token"], TOKEN, "the session token goes with the request");
  assert.ok(!JSON.stringify(req.init.headers).includes(SECRET), "the secret key is never sent – only the signature");
  const exp = await checkCloudKeys(backend, { fetchImpl: fakeFetch(403, stsErr("ExpiredToken", "The security token included in the request is expired")), force: true });
  assert.equal(exp.state, "expired");
  assert.match(exp.evidence, /HTTP 403 ExpiredToken: The security token included in the request is expired/);
  const bad = await checkCloudKeys(backend, { fetchImpl: fakeFetch(403, stsErr("InvalidClientTokenId", "The security token included in the request is invalid.")), force: true });
  assert.equal(bad.state, "invalid");
  const down = await checkCloudKeys(backend, { fetchImpl: async () => { throw new Error("getaddrinfo ENOTFOUND"); }, force: true });
  assert.equal(down.state, "unknown", "no answer proves nothing");
  for (const r of [ok, exp, bad, down]) for (const v of [SECRET, TOKEN, AKID]) assert.ok(!r.evidence.includes(v), `${v} never in the evidence`);
  // cached 10 minutes: the next check needs no call
  await checkCloudKeys(backend, { fetchImpl: fakeFetch(200, stsOk), force: true });
  const cached = await checkCloudKeys(backend, { fetchImpl: async () => { throw new Error("must not be called"); } });
  assert.equal(cached.state, "valid");
  assert.equal((await checkCloudKeys(backend, { fetchImpl: fakeFetch(200, stsOk), now: Date.now() + 11 * 60_000, force: false })).state, "valid", "re-checked after 10 minutes");
  // keys saved from Teams win over .env (the merge the backend runs with); a missing secret is invalid without a call
  setSecret(`qa.${backend.id}.env`, JSON.stringify({ AWS_SECRET_ACCESS_KEY: "" }));
  assert.equal((await checkCloudKeys(backend, { fetchImpl: async () => { throw new Error("no call"); }, force: true })).state, "invalid");
  setSecret(`qa.${backend.id}.env`, "{}");
  // a backend without any key this plugin can check: unknown (Azure, Google… are added as providers later)
  const { backend: other } = pair("nokeys", "AZURE_CLIENT_ID=x\nDATABASE_URL=postgres://x\n");
  assert.equal((await checkCloudKeys(other, { fetchImpl: fakeFetch(200, stsOk), force: true })).state, "unknown");
});

test("3: keys sent in Teams are dated, their expiry kept when the message says it; an expiry that has passed is proof enough", async () => {
  const { noteKeysReceived, keysExpireAt, checkCloudKeys } = await import("../engine/cloudKeys.js");
  const { backend } = pair("expiry");
  noteKeysReceived(backend, { AWS_ACCESS_KEY_ID: AKID, AWS_CREDENTIAL_EXPIRATION: "2026-11-21T10:00:00Z" });
  assert.equal(keysExpireAt(backend), "2026-11-21T10:00:00.000Z");
  noteKeysReceived(backend, { AWS_ACCESS_KEY_ID: AKID }, "here you go, they expire at 2026-11-22T08:30:00Z");
  assert.equal(keysExpireAt(backend), "2026-11-22T08:30:00.000Z");
  const r = await checkCloudKeys(backend, { fetchImpl: async () => { throw new Error("no call needed"); }, force: true, now: Date.parse("2026-11-23T00:00:00Z") });
  assert.equal(r.state, "expired");
  assert.match(r.evidence, /expiry sent with the keys \(2026-11-22T08:30:00\.000Z\) has passed/);
  noteKeysReceived(backend, { AWS_ACCESS_KEY_ID: AKID });
  assert.equal(keysExpireAt(backend), undefined, "new keys without an expiry: none known");
  assert.match(src("engine/qaCredentials.js"), /noteKeysReceived\(target, c\.env, text\)/, "the Teams reply records them");
});

test("4: authenticator steps – the wait to the next 30 s window, and a code is never used twice in one window", async () => {
  const { nextTotpWindowMs, noteTotpUsed, sameTotpWindow, totp } = await import("../engine/qaSession.js");
  assert.equal(nextTotpWindowMs(0), 30_000);
  assert.equal(nextTotpWindowMs(29_999), 1);
  assert.equal(nextTotpWindowMs(30_000), 30_000);
  assert.equal(nextTotpWindowMs(45_500), 14_500);
  const s = "JBSWY3DPEHPK3PXP";
  assert.equal(sameTotpWindow(s, 61_000), false, "never used");
  noteTotpUsed(s, 61_000);
  assert.equal(sameTotpWindow(s, 89_999), true, "same 30 s step");
  assert.equal(sameTotpWindow(s, 90_000), false, "the next step");
  assert.equal(totp(s, 61_000), totp(s, 89_999), "same window, same code – why the second sign-in was refused");
  const qs = src("engine/qaSession.js");
  assert.match(qs, /const code = await freshTotp\(secret\);/, "every sign-in waits for a fresh code");
  assert.match(qs, /noteTotpUsed\(totpSecret\);/, "the sign-up's own MFA step counts as a use");
});

test("5: sign-in steps are retried by cause – throttling backs off, a reused code waits once, a refused account comes back at once", async () => {
  const { signInByCause } = await import("../engine/localStack.js");
  let calls = 0;
  const throttledTwice = await signInByCause(async () => (++calls <= 2 ? { reason: "the demo login failed (HTTP 503 AUTH_SERVICE_UNAVAILABLE)", status: 503 } : { access: "a", via: "x" }), () => "ERROR TooManyRequestsException: Rate exceeded");
  assert.equal(calls, 3);
  assert.ok(!("reason" in throttledTwice));
  calls = 0;
  const reused = await signInByCause(async () => { calls++; return { reason: "the authenticator code was not accepted (HTTP 401)", status: 401, sameWindow: true }; }, () => "");
  assert.equal(calls, 2, "one more try in the next window, not more");
  assert.equal((reused as any).cause, "totp_reused");
  calls = 0;
  const refused = await signInByCause(async () => { calls++; return { reason: "the demo login failed (HTTP 401)", status: 401 }; }, () => "ERROR NotAuthorizedException: Incorrect username or password.");
  assert.equal(calls, 1);
  assert.equal((refused as any).cause, "account");
  assert.match((refused as any).evidence, /NotAuthorizedException/);
  calls = 0;
  await signInByCause(async () => { calls++; return { reason: "the demo login failed (fetch failed)" }; }, () => "");
  assert.equal(calls, 4, "the network: 3 more tries, as before");
  calls = 0;
  await signInByCause(async () => { calls++; return { reason: "x", status: 429 }; }, () => "", 1);
  assert.equal(calls, 2, "renew: once per cause");
  const ls = src("engine/localStack.js");
  const fn = ls.slice(ls.indexOf("export async function liveStackFor"), ls.indexOf("export function ciDatabaseImage"));
  // 3.3: the real sign-in's failure branch (the local-session branch before it stops the stack on its own failures)
  const failBranch = fn.slice(fn.indexOf("const reason = `no login for the live local app"));
  assert.ok(failBranch.indexOf("signInReason(f)") >= 0 && failBranch.indexOf("signInReason(f)") < failBranch.indexOf("await stack.stop()"), "the backend's log is read before it is stopped");
  assert.match(fn, /live\.lastProblem = \{ reason: `renewing the live sign-in failed/, "a failed renew is kept for the screenshots");
  assert.match(fn, /if \(stack\.ownDb && !account\)/, "a temporary database tries the kept account first");
  assert.ok(!/\bdelete\w*User|adminDeleteUser/i.test(fn), "no deletion calls to an identity provider");
});

test("6: keys are asked for only when a check proves them bad – throttling or a reused code gets a short note with the real cause", async () => {
  const { askForLogin } = await import("../engine/localStack.js");
  const { checkCloudKeys } = await import("../engine/cloudKeys.js");
  const sent = () => db().prepare("SELECT title, body FROM notifications WHERE channel='inbox' ORDER BY created_at, rowid").all() as { title: string; body: string }[];
  const { backend, frontend } = pair("ask");
  await checkCloudKeys(backend, { fetchImpl: fakeFetch(200, stsOk), force: true });          // the keys work (cached)
  const before = sent().length;
  const d1 = await askForLogin(frontend, "the demo login failed (HTTP 503 AUTH_SERVICE_UNAVAILABLE)", "KAN-900", { cause: "throttled", evidence: "TooManyRequestsException: Rate exceeded" });
  assert.equal(d1.askedForKeys, false);
  assert.equal(d1.keys?.state, "valid");
  const note = sent().slice(before);
  assert.equal(note.length, 1);
  assert.doesNotMatch(note[0].title, /send fresh/i, "no keys asked for");
  assert.match(note[0].body, /throttling[\s\S]*TooManyRequestsException: Rate exceeded[\s\S]*Cloud keys: valid/);
  const d2 = await askForLogin(frontend, "the authenticator code was not accepted (HTTP 401)", "KAN-900", { cause: "totp_reused" });
  assert.equal(d2.askedForKeys, false);
  assert.equal(sent().length, before + 1, "the note: at most once an hour per frontend");
  // the keys expired: asked, with the check's own words as proof
  await checkCloudKeys(backend, { fetchImpl: fakeFetch(403, stsErr("ExpiredToken", "The security token included in the request is expired")), force: true });
  const d3 = await askForLogin(frontend, "the demo login failed (HTTP 503 AUTH_SERVICE_UNAVAILABLE)", "KAN-900", { cause: "service_down" });
  assert.equal(d3.askedForKeys, true);
  const ask = sent().slice(before + 1);
  assert.equal(ask.length, 1);
  assert.match(ask[0].title, /KAN-900: please send fresh AWS keys/);
  assert.match(ask[0].body, /Checked: AWS STS GetCallerIdentity says the keys are \*\*expired\*\* – `the identity check answered HTTP 403 ExpiredToken/);
  for (const v of [SECRET, TOKEN, AKID]) assert.ok(!ask[0].body.includes(v));
  // the keys check knows nothing (no check possible), but the backend's log names expired keys: asked, quoting that line
  const { frontend: fe2 } = pair("ask2", "DATABASE_URL=postgres://x\n");
  const d4 = await askForLogin(fe2, "x", "KAN-901", { cause: "keys_expired", evidence: "ExpiredTokenException: The security token included in the request is expired" });
  assert.equal(d4.askedForKeys, true);
  assert.match(sent().at(-1)!.body, /The backend's own log says the backend's cloud keys have expired – `ExpiredTokenException/);
});

test("7: a capture on fake answers after the live app failed is NOT taken and never goes into a PR as real; skipped → labelled test data", async () => {
  const { withScreenshots, screenshotsLine, STUB_LABEL, SETTLE_HELPER } = await import("../engine/screenshots.js");
  const { repo, origin } = makeRepo("stubshots");
  process.env.AIW_GIT_PUSH_URL = origin;                     // the screenshot branch goes to the local bare repository
  const shots = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-stub-"));
  fs.writeFileSync(path.join(shots, "chat-desktop.png"), "png");
  const stub = { taken: false, stubbed: true, reason: "not tested in the live local app – no login for the live local app: … (fake API answers were used)", pages: [{ name: "chat", route: "/chat", state: "edit", desktop: path.join(shots, "chat-desktop.png") }], problems: [], at: "" };
  const project = normaliseProject({ id: "stubshots", github: { repo: "acme/stubshots" }, local: { path: repo }, roles: [] });
  const t = createTask({ projectId: "stubshots", source: "jira", sourceRef: "KAN-910", title: "x", kind: "assigned", data: { ticket: { key: "KAN-910" }, screenshots: stub } }) as Task;
  const body = withScreenshots(t, project, "## Summary\nx\n\n## Screenshots\n\nNone.\n", "AUTHORIZATION: basic dGVzdA==");
  assert.doesNotMatch(body, /<img/, "no stub picture in the PR as if real");
  assert.match(body, /Could not be taken automatically: not tested in the live local app/);
  assert.match(screenshotsLine(stub as any), /Could not be taken – [\s\S]*test data only/);
  const waived = { ...t, data: { ...t.data, screenshotsWaived: { by: "sneha", at: "" } } } as Task;
  const out = withScreenshots(waived, project, "## Summary\nx\n\n## Screenshots\n\nNone.\n", "AUTHORIZATION: basic dGVzdA==");
  assert.match(out, /<img src="[^"]+chat-desktop\.png\?raw=true"/);
  assert.match(out, new RegExp(`\\*\\*chat\\*\\* – edit \\(\`/chat\`\\) – ${STUB_LABEL}`), "each picture labelled");
  assert.match(out, /Live screenshots skipped on request \(sneha\)/);
  assert.match(sh(repo, "ls-remote", "origin", "refs/heads/pr-screenshots/KAN-910"), /pr-screenshots\/KAN-910/);
  const shotsSrc = src("engine/screenshots.js");
  assert.match(shotsSrc, /return done\(\{ \.\.\.v, taken: false, stubbed: v\.pages\.length > 0, reason: note/, "the live app failed: not taken");
  assert.match(shotsSrc, /if \(live\.noBackend\) return done\(\{ \.\.\.v, stubbed: true/, "no backend at all: fake answers are the only way, marked as such");
  // the capture spec's settle helper: network quiet, fonts, animations finished (capped), animations off
  assert.match(SETTLE_HELPER, /waitForLoadState\("networkidle", \{ timeout: 5_000 \}\)\.catch/);
  assert.match(SETTLE_HELPER, /document as any\)\.fonts\?\.ready/);
  assert.match(SETTLE_HELPER, /document\.getAnimations\(\)[\s\S]*a\.finished[\s\S]*setTimeout\(r, cap\)/);
  assert.match(SETTLE_HELPER, /maxAnimationMs = 3_000/);
  assert.match(SETTLE_HELPER, /animations: "disabled"/);
  assert.match(shotsSrc, /fs\.writeFileSync\(path\.join\(shots, SETTLE_FILE\), SETTLE_HELPER\);/, "written next to the spec");
  // 3.3 (C5): proof() settles the page the same way first, then photographs only the block that proves the criterion
  assert.match(shotsSrc, /Take EVERY picture with the ready helper: \\`import \{ (shot|proof) \} from "\.\/settle";\\`/, "the agent is told to use it");
});

test("8: work paused with a time to try again goes back in the queue once that time has passed (and keeps its try count)", async () => {
  const { resumeRetryDueTasks } = await import("../engine/envResume.js");
  const { retryAfterFor } = await import("../engine/cloudKeys.js");
  const { repo } = makeRepo("retry");
  upsertProject(normaliseProject({ id: "retry", jira: { site: "x.atlassian.net", keys: ["KAN"] }, github: { repo: "x/retry", baseBranch: "main" }, local: { path: repo }, roles: ["frontend-developer"] }));
  let t = createTask({ projectId: "retry", source: "jira", sourceId: "id-KAN-920", sourceRef: "KAN-920", title: "x", kind: "assigned" as any, state: "TRIAGED" as any, data: {} });
  t = transition(t.id, "QUEUED", "test");
  t = transition(t.id, "RUNNING", "test");
  t = transition(t.id, "PAUSED", "Approved – the PR waits only for its screenshots");
  const due = new Date(Date.now() + 15 * 60_000).toISOString();
  mergeData(t.id, { blocked: { reason: "screenshots", cause: "throttled", retryAfter: due, retries: 0 }, shotRetries: 0 });
  assert.deepEqual(resumeRetryDueTasks(), [], "not yet");
  assert.deepEqual(resumeRetryDueTasks(Date.now() + 16 * 60_000), ["KAN-920"]);
  const after = getTask(t.id)!;
  assert.equal(after.state, "QUEUED");
  // the resume clears the pause marker (autoResume); the try count is kept beside it so the back-off keeps growing
  assert.equal(after.data.shotRetries, 0, "the try count stays for the next failure");
  assert.ok(!after.data.blocked?.retryAfter, "no retry time left behind");
  // the back-off and its end
  const now = Date.parse("2026-11-21T10:00:00Z");
  assert.equal(retryAfterFor("throttled", 0, now), "2026-11-21T10:15:00.000Z");
  assert.equal(retryAfterFor("throttled", 2, now), "2026-11-21T11:00:00.000Z");
  assert.equal(retryAfterFor("service_down", 1, now), "2026-11-21T10:20:00.000Z");
  assert.equal(retryAfterFor("throttled", 4, now), undefined, "then a person decides");
  assert.equal(retryAfterFor("account", 0, now), undefined, "waiting does not fix a refused account");
  assert.match(src("daemon/agentd.js"), /resumeEnvironmentBlockedTasks\(\) \+ resumeRetryDueTasks\(\)\.length/, "on the daemon's periodic re-check");
  assert.match(src("engine/screenshots.js"), /const decision = await askForLogin\(p, login, ref, s\?\.signIn\);\s*if \(decision\.askedForKeys\)/, "the PR waits for keys only when they were asked for");
});
