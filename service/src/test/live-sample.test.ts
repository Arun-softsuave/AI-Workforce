import { testHome } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { saveSettings, loadSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, getProject, type Settings, type ProjectConfig } from "../core/config.js";
import { builtInProfile, profileOf } from "../engine/testProfile.js";
import { ciDatabaseImage, lockedEnvFor, isPythonBackend, backendOf, frontendCookieNames, liveStackFor, signInByCause, readDotEnv } from "../engine/localStack.js";
import { totp, nextTotpWindowMs, noteTotpUsed, sameTotpWindow, flowFromSpec, getSession, createDemoAccount, signUpFlow } from "../engine/qaSession.js";
import { classifySignIn } from "../engine/cloudKeys.js";
import { webApp, captureScreenshots } from "../engine/screenshots.js";
import { detectCiPipeline, localCiJobs, ciNotCheckedLocally } from "../brain/ciPipeline.js";
import { createTask, getTask, updateTask } from "../engine/tasks.js";
import { buildStepCtx } from "../engine/stepRun.js";
import { MockRunner } from "../agents/runner.js";
import { sampleAppDir, sampleRepo, sampleGit } from "./sampleApp.js";

/**
 * 21 Nov (E1): the live paths proved on a real (tiny, generic) product – not only by matching source text.
 *
 * The sample product (service/test-fixtures/sample-app): a FastAPI backend (Postgres via DATABASE_URL, one Alembic
 * migration, sign-up → sign-in → authenticator code, a code already used in its 30 s window refused, a 429 throttle
 * mode) and a dependency-free web frontend (its server turns the session cookie into a bearer token) with a Playwright
 * spec. Nothing in the plugin knows it: everything is read from its files, its CI workflow and its OpenAPI description.
 *
 * Always on (light): the fixture stays valid – the backend's run profile, CI database image, lockfiles, the frontend's
 * web app, cookie names and pairing, the sign-up flow from the API description, and the authenticator-code timing.
 * Opt-in (heavy: Docker, uv, a browser – AIW_LIVE_TESTS=1, `npm run test:live`): a temporary Postgres from the CI image
 * with a branch's migrations → the backend started → a throwaway account made and signed in with TOTP → a renew in the
 * same 30 s window (waits for the next code) → throttle mode (classified "throttled", retried) → a real Playwright
 * screenshot through captureScreenshots.
 */

// `npm run test:live` turns it on as well (npm names the script it runs; no shell-specific `VAR=1` needed on Windows)
const LIVE = process.env.AIW_LIVE_TESTS === "1" || process.env.npm_lifecycle_event === "test:live";
const SKIP = !LIVE && "set AIW_LIVE_TESTS=1 to run (needs Docker, uv, Playwright; heavy)";
if (LIVE) {
  // the live run uses the real things the other tests switch off
  delete process.env.AIW_NO_DOCKER;
  delete process.env.AIW_FAST_RETRY;
  delete process.env.AIW_NO_TOOL_INSTALL;
}

const S = (): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as Settings);
saveSettings(S());

const FIX = sampleAppDir();
const BACKEND = path.join(FIX, "backend");
const FRONTEND = path.join(FIX, "frontend");
const project = (id: string, dir: string, over: Record<string, any> = {}): ProjectConfig => {
  upsertProject(normaliseProject({ id, github: { repo: `acme/${id}`, baseBranch: "main" }, local: { path: dir }, ...over }));
  return getProject(id)!;
};
/** What the stack profiler reads from the backend's routes (built-in rules know no MFA path): its sign-in endpoints. */
const LOGIN = { ...builtInProfile({ id: "x", local: { path: BACKEND } } as ProjectConfig).login, path: "/auth/login", mfaPath: "/auth/mfa/verify", mfaTokenField: "mfa_token", mfaCodeField: "code", registerPath: "/auth/register", mfaSetupPath: "/auth/mfa/setup", mfaSetupVerifyPath: "/auth/mfa/setup/verify" };

// ------------------------------------------------------------------ light: the fixture stays valid (always on)

test("sample app: the backend's run profile is derived from its own files (start, migrate, health, database, CI image)", () => {
  const be = project("sample-notes-api", BACKEND, { group: "sample-notes", roles: ["backend-developer"] });
  const p = profileOf(be);
  assert.equal(p.role, "backend");
  assert.equal(p.language, "python");
  assert.equal(p.start, "{python} -m uvicorn app.main:app --host 127.0.0.1 --port {port}");
  assert.equal(p.migrate, "{python} -m alembic upgrade head");
  assert.equal(p.health, "/health");
  assert.equal(p.database.engine, "postgres");
  assert.ok(p.database.urlVars.includes("DATABASE_URL"));
  assert.ok(Object.keys(readDotEnv(BACKEND, [".env.example"])).includes("DATABASE_URL"), ".env.example names the database variable");
  assert.equal(ciDatabaseImage(be, "postgres"), "postgres:16", "the temporary database uses the image the repository's CI tests with");
  assert.ok(isPythonBackend(BACKEND));
  assert.ok(lockedEnvFor(BACKEND), "uv.lock is there – the backend runs in the environment its lockfile asks for");
  const lock = fs.readFileSync(path.join(BACKEND, "uv.lock"), "utf8");
  for (const pkg of ["fastapi", "uvicorn", "sqlalchemy", "alembic", "psycopg", "pytest"]) assert.match(lock, new RegExp(`^name = "${pkg}"$`, "m"), `${pkg} is locked`);
  assert.ok(fs.readdirSync(path.join(BACKEND, "alembic", "versions")).some((f) => /^0001_.*\.py$/.test(f)), "one migration");
  // CI: lint and test run here (the test job with its Postgres service), contract-tests needs a secret – GitHub only
  const ci = detectCiPipeline(BACKEND);
  assert.deepEqual(localCiJobs(ci, "python", { withServices: true }).map((j) => j.job), ["lint", "test"]);
  assert.deepEqual(ciNotCheckedLocally(ci), ["contract-tests"]);
});

test("sample app: the frontend is a web app with Playwright, paired with the backend; its cookie and the sign-up flow are read, not built in", () => {
  const be = project("sample-notes-api", BACKEND, { group: "sample-notes", roles: ["backend-developer"], qa: { profile: { login: LOGIN } } });
  const fe = project("sample-notes-web", FRONTEND, { group: "sample-notes", roles: ["frontend-developer"] });
  assert.deepEqual(webApp(fe), { start: "npm run dev -- --port {port}" });
  assert.equal(backendOf(fe)?.id, be.id, "paired by the product group");
  assert.deepEqual(frontendCookieNames(FRONTEND), [{ constName: "ACCESS_TOKEN_COOKIE", cookie: "sample_notes_access" }]);
  const pkg = JSON.parse(fs.readFileSync(path.join(FRONTEND, "package.json"), "utf8"));
  const lock = JSON.parse(fs.readFileSync(path.join(FRONTEND, "package-lock.json"), "utf8"));
  assert.equal(lock.packages[""].devDependencies["@playwright/test"], pkg.devDependencies["@playwright/test"], "package-lock matches package.json");
  // the flow the plugin makes its own test account with, from the backend's OpenAPI description (FastAPI serves it)
  const spec = JSON.parse(fs.readFileSync(path.join(BACKEND, "openapi.snapshot.json"), "utf8"));
  const origin = "http://127.0.0.1:9";
  const flow = flowFromSpec(spec, origin, profileOf(be).login, { register: "", login: "", setup: "", setupVerify: "", body: () => ({}), fromSpec: false });
  assert.equal(flow.fromSpec, true);
  assert.deepEqual([flow.register, flow.login, flow.setup, flow.setupVerify], ["/api/auth/register", "/api/auth/login", "/api/auth/mfa/setup", "/api/auth/mfa/setup/verify"].map((p) => `${origin}${p}`));
  assert.equal(flow.proofField, undefined, "no email proof needed");
  const body = flow.body("qa-demo-x@example.com", "Pw-123456789!");
  assert.deepEqual(Object.keys(body).sort(), ["email", "password"]);
  assert.ok(!JSON.stringify(spec).includes("/_test/"), "the test controls are not in the public description");
});

test("sample app: authenticator codes – RFC 6238 vector, the next-window wait and the reused-code / throttle retries", async () => {
  // the same RFC vector the backend's own pytest checks (tests/test_totp.py): both sides compute the same codes
  const rfc = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";                 // base32 of the ASCII secret "12345678901234567890"
  assert.equal(totp(rfc, 59_000), "287082");
  assert.equal(nextTotpWindowMs(60_000), 30_000);
  assert.equal(nextTotpWindowMs(61_500), 28_500);
  assert.equal(nextTotpWindowMs(89_999), 1);
  // a code accepted at t is the same code until the window ends – the next sign-in must wait
  const secret = "JBSWY3DPEHPK3PXP";
  noteTotpUsed(secret, 120_000 + 5_000);
  assert.equal(sameTotpWindow(secret, 120_000 + 29_999), true);
  assert.equal(sameTotpWindow(secret, 150_000), false);
  assert.notEqual(totp(secret, 125_000), totp(secret, 150_000));
  // the retries by cause (milliseconds here): a refused reused code → once more; a 429 → again; a refused account → no retry
  const fast = process.env.AIW_FAST_RETRY;
  process.env.AIW_FAST_RETRY = "1";
  try {
    const answers = (list: any[]) => { let i = 0; return async () => list[Math.min(i++, list.length - 1)]; };
    const ok = { access: "a", via: "x" };
    let f = answers([{ reason: "the authenticator code was not accepted (HTTP 401 CODE_ALREADY_USED)", status: 401, code: "CODE_ALREADY_USED", sameWindow: true }, ok]);
    assert.deepEqual(await signInByCause(f, () => ""), ok);
    f = answers([{ reason: "the demo login failed (HTTP 429 TooManyRequestsException)", status: 429, code: "TooManyRequestsException" }, ok]);
    assert.deepEqual(await signInByCause(f, () => "sign-in refused: TooManyRequestsException: Rate exceeded", 1), ok);
    f = answers([{ reason: "the demo login failed (HTTP 401 NotAuthorizedException)", status: 401, code: "NotAuthorizedException" }, ok]);
    const refused: any = await signInByCause(f, () => "");
    assert.equal(refused.cause, "account");
  } finally { if (fast === undefined) delete process.env.AIW_FAST_RETRY; else process.env.AIW_FAST_RETRY = fast; }
  // the backend's own log lines classify as the cause they are
  assert.equal(classifySignIn({ backendLog: "MFA verify refused: the authenticator code was already used" }).cause, "totp_reused");
  assert.equal(classifySignIn({ backendLog: "sign-in refused: TooManyRequestsException: Rate exceeded" }).cause, "throttled");
});

// ------------------------------------------------------------------ heavy: the real thing (AIW_LIVE_TESTS=1)

const run = (cmd: string, args: string[], cwd?: string, timeout = 10 * 60_000) =>
  execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout, windowsHide: true, shell: process.platform === "win32" && cmd === "npm" }).trim();
const getJson = async (url: string, init: RequestInit = {}) => { const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) }); return { status: r.status, json: await r.json().catch(() => undefined) as any }; };
const postJson = (url: string, body: unknown) => getJson(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** The capture spec the screenshotter agent would write – fixed here, so the run is the plugin's path without a model. */
const CAPTURE_SPEC = `import { test, expect } from "@playwright/test";
import { shot } from "./settle";
import { useLiveSession } from "../e2e/live/session";

test("notes", async ({ page, context, baseURL }) => {
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await useLiveSession(context, baseURL!);
  await page.goto("/");
  await expect(page.locator(".note").first()).toBeVisible();
  await shot(page, ".aiw-shots/out/notes-desktop.png");
  await page.setViewportSize({ width: 390, height: 844 });
  await shot(page, ".aiw-shots/out/notes-mobile.png");
});
`;

test("live: temporary database from the CI image with the branch's migrations → backend → TOTP sign-in, same-window renew, throttle retry → Playwright screenshot", { skip: SKIP, timeout: 45 * 60_000 }, async () => {
  // what this run needs, said plainly when it is missing
  try { run("docker", ["info", "--format", "{{.ServerVersion}}"], undefined, 60_000); } catch { assert.fail("Docker is not running – start Docker Desktop, then run `npm run test:live` again"); }
  try { run("npm", ["--version"]); } catch { assert.fail("npm is needed for the frontend"); }

  // the developer's .env (from .env.example), test controls on; its database points at a port nothing listens on, so a
  // local Postgres on this computer is never used by mistake – the plugin must make its own temporary one
  const envFile = fs.readFileSync(path.join(BACKEND, ".env.example"), "utf8").replace("SAMPLE_TEST_CONTROLS=0", "SAMPLE_TEST_CONTROLS=1").replace("localhost:5432/", "localhost:59999/");
  const { repo: beRepo } = sampleRepo("backend", "sample-notes-api", { ".env": envFile });
  const { repo: feRepo } = sampleRepo("frontend", "sample-notes-web");
  // a branch that adds a migration: its backend must run on a temporary database with it (never the .env one)
  sampleGit(beRepo, "checkout", "-q", "-b", "feature/pinned-notes");
  fs.writeFileSync(path.join(beRepo, "alembic", "versions", "0002_pinned.py"), [
    '"""notes.pinned\n\nRevision ID: 0002_pinned\nRevises: 0001_notes\n"""',
    "from alembic import op", "import sqlalchemy as sa", "",
    'revision = "0002_pinned"', 'down_revision = "0001_notes"', "branch_labels = None", "depends_on = None", "", "",
    "def upgrade() -> None:", '    op.add_column("notes", sa.Column("pinned", sa.Boolean, nullable=False, server_default=sa.false()))', "", "",
    "def downgrade() -> None:", '    op.drop_column("notes", "pinned")', "",
  ].join("\n"));
  sampleGit(beRepo, "add", "-A");
  sampleGit(beRepo, "commit", "-q", "-m", "pinned notes");
  const branchSha = sampleGit(beRepo, "rev-parse", "HEAD");
  sampleGit(beRepo, "checkout", "-q", "main");
  run("npm", ["ci", "--no-audit", "--no-fund"], feRepo, 15 * 60_000);

  const be = project("sample-notes-api", beRepo, { group: "sample-notes", roles: ["backend-developer"], qa: { profile: { login: LOGIN } } });
  const fe = project("sample-notes-web", feRepo, { group: "sample-notes", roles: ["frontend-developer"] });
  const containers = () => run("docker", ["ps", "-a", "--format", "{{.Names}} {{.Image}}"]).split(/\r?\n/).filter((l) => /^aiw-qa-postgres-/.test(l));
  const before = new Set(containers().map((l) => l.split(" ")[0]));
  let live: Awaited<ReturnType<typeof liveStackFor>> | undefined;
  try {
    // 1) temporary database (CI image), the branch's migrations, the backend, a throwaway account signed in with TOTP
    live = await liveStackFor(fe, undefined, "live-sample", branchSha, false);
    assert.ok("env" in live, `the live stack started: ${"reason" in live ? live.reason : ""}`);
    assert.match(live.note, /docker temporary database with this branch's migrations/);
    assert.match(live.note, /signed in with the plugin's own test account/);
    const mine = containers().filter((l) => !before.has(l.split(" ")[0]));
    assert.equal(mine.length, 1, "one temporary database container");
    assert.equal(mine[0].split(" ")[1], "postgres:16", "the image the repository's CI uses");
    const container = mine[0].split(" ")[0];
    assert.equal(run("docker", ["exec", container, "psql", "-U", "postgres", "-d", "qa", "-tAc", "select version_num from alembic_version"]), "0002_pinned", "the branch's migration is applied");
    const api = live.env.AIW_API;
    const origin = new URL(api).origin;
    const auth = { headers: { Authorization: `Bearer ${live.env.E2E_ACCESS_TOKEN}` } };
    const notes = await getJson(`${api}/notes`, auth);
    assert.equal(notes.status, 200);
    assert.equal(notes.json[0]?.title, "Welcome", "sign-up wrote to the migrated database");
    assert.equal((await signUpFlow(origin, api, profileOf(be).login)).fromSpec, true, "the sign-up flow came from the live OpenAPI description");

    // 2) a renew right after the account's first code: same 30 s window → the plugin waits for the next code
    const s0 = (await getJson(`${api}/_test/stats`)).json;
    await live.renew!();
    assert.equal(live.lastProblem, undefined, `renew worked: ${live.lastProblem?.reason ?? ""}`);
    const s1 = (await getJson(`${api}/_test/stats`)).json;
    assert.equal(s1.verified_steps.length, s0.verified_steps.length + 1);
    assert.ok(s1.verified_steps.at(-1) > s0.verified_steps.at(-1), "a NEW window's code was used");
    assert.equal(s1.reused_refused, s0.reused_refused, "the plugin waited instead of sending the used code");

    // the backend really refuses a code already used in its window – classified as such, then the sign-in waits and works
    const made = await createDemoAccount(fe, be, api, { keep: false });
    assert.ok("made" in made && made.made?.totp, "a second throwaway account with its authenticator");
    const acct = (made as any).made as { email: string; password: string; totp: string };
    const challenge = (await postJson(`${api}/auth/login`, { email: acct.email, password: acct.password })).json.mfa_token;
    const reused = await postJson(`${api}/auth/mfa/verify`, { mfa_token: challenge, code: totp(acct.totp) });
    if (sameTotpWindow(acct.totp)) {
      assert.equal(reused.status, 401);
      assert.equal(classifySignIn({ status: 401, code: reused.json.error.code, text: reused.json.error.message, sameWindowAsLastCode: true, backendLog: live.log!() }).cause, "totp_reused");
    }
    const again = await signInByCause(() => getSession(fe, be, api, acct, { fresh: true, totp: acct.totp }), live.log!, 1);
    assert.ok("access" in again, `signed in after the window: ${(again as any).reason ?? ""}`);

    // 3) throttle mode: the next sign-in answers 429 → classified "throttled" from the backend's own line, retried, works
    const s2 = (await getJson(`${api}/_test/stats`)).json;
    await postJson(`${api}/_test/throttle`, { count: 1 });
    await live.renew!();
    const afterThrottle = live.lastProblem as { reason: string } | undefined;   // set again by this renew
    assert.ok(!afterThrottle, `renew after throttling worked: ${afterThrottle?.reason ?? ""}`);
    const s3 = (await getJson(`${api}/_test/stats`)).json;
    assert.equal(s3.throttled, s2.throttled + 1, "one sign-in was throttled");
    assert.equal(s3.logins, s2.logins + 2, "and tried again");
    assert.equal(classifySignIn({ status: 429, backendLog: live.log!() }).cause, "throttled");
  } finally {
    if (live && "stop" in live) await live.stop();
  }
  assert.deepEqual(containers().filter((l) => !before.has(l.split(" ")[0])), [], "the temporary database is removed");

  // 4) PR screenshots through the plugin's own path (live stack on the base branch, built copy, Playwright, kept PNGs)
  const wt = path.join(testHome, "fe-task");
  sampleGit(feRepo, "worktree", "add", "-q", "--detach", wt, "main");
  const t = createTask({ projectId: fe.id, source: "manual", title: "notes page", kind: "assigned", state: "RUNNING" as any, data: { baseSha: sampleGit(feRepo, "rev-parse", "HEAD"), plan: { summary: "Show the notes" } } });
  updateTask(t.id, { worktree: wt });
  const ctx = buildStepCtx({ task: getTask(t.id)!, project: fe, settings: loadSettings(), runner: new MockRunner() });
  const asked: string[] = [];
  ctx.agent = (async (name: string, prompt: string, opts: any = {}) => {
    asked.push(name);
    if (/Write the spec now/.test(prompt)) { fs.writeFileSync(path.join(opts.cwd, ".aiw-shots", "capture.spec.ts"), CAPTURE_SPEC); return { data: {} }; }
    return { data: { pages: [{ name: "notes", route: "/", state: "signed in", desktop: ".aiw-shots/out/notes-desktop.png", mobile: ".aiw-shots/out/notes-mobile.png", ok: true }], problems: [] } };
  }) as any;
  const shots = await captureScreenshots(ctx);
  assert.ok(shots, "a web app with Playwright");
  assert.equal(shots!.taken, true, `taken: ${shots!.reason ?? ""}`);
  assert.ok(!shots!.stubbed, "live pictures, not fake API answers");
  const png = shots!.pages[0]?.desktop;
  assert.ok(png && fs.existsSync(png), "the desktop picture is kept");
  assert.deepEqual([...fs.readFileSync(png!).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], "a PNG");
  assert.ok(asked.every((a) => a === "screenshotter"));
  assert.deepEqual(containers().filter((l) => !before.has(l.split(" ")[0])), [], "the screenshot run's database is removed too");
});
