import http from "node:http";
import { URL } from "node:url";
import { loadSettings, v39On } from "../core/config.js";
import { logger } from "../core/log.js";
import { audit } from "../core/db.js";
import { getSecret, setSecret } from "../core/secrets.js";
import { randomToken } from "../core/util.js";
import { connect, disconnect, PROVIDERS, type Provider } from "../connectors/registry.js";
import { SLACK_APP_MANIFEST } from "../connectors/slack.js";
import { statusSnapshot, taskDetail, tasksList, inboxView, cost } from "./ops.js";
import { decideAndApply, cancelTask, resumeTask, refreshTask, startAwaiting, pauseAll, resumeAll, tick, answerTask } from "../engine/engine.js";
import { markInboxRead } from "../notify/router.js";
import { runTicket, pollAll } from "../intake/intake.js";
import { askBrain, brainSummary, onboardProject, confirmBrain, refreshProject } from "../brain/brain.js";
import { dashboardHtml, connectHtml } from "./dashboard.js";
import { dashboardRoutes, overviewSnapshot } from "./dashboardData.js";
import { handleStream } from "./stream.js";
import { webPage, webAsset, webHeaders } from "./web.js";

/**
 * Local API + dashboard. Bound to 127.0.0.1 only. Every /api call needs the X-AIW-Token header
 * (a custom header cannot be sent cross-site without CORS, which we never grant -> CSRF protection).
 */
type Handler = (m: RegExpMatchArray, body: any, url: URL) => Promise<any> | any;
const routes: [string, RegExp, Handler][] = [];
const r = (method: string, re: RegExp, h: Handler) => routes.push([method, re, h]);
const approver = () => loadSettings().profile.name || "local user";

r("GET", /^\/api\/health$/, () => ({ ok: true, pid: process.pid }));
r("POST", /^\/api\/qa$/, async (_m, b) => {
  const { startQaFromText } = await import("../engine/qa.js");
  const message = await startQaFromText(String(b.pr ?? ""), b.ticket ? String(b.ticket) : undefined, String(b.by ?? approver()), "claude-code");
  await tick();
  return { ok: true, message };
});
r("POST", /^\/api\/fix$/, async (_m, b) => {
  const mode = b.issues ? "issues" : b.ci ? "ci" : "comments";
  // 20 Nov: `aiw fix KAN-54@nue-backend --ci` made a loose FIX-149 beside the ticket (a duplicate of the ticket's own
  // job, and its decisions landed on the wrong item). Same route as Teams: the fix is a job on the ticket's own item.
  if (mode !== "issues") {
    const { runTool } = await import("../conductor/tools.js");
    const who = String(b.by ?? approver());
    const r = await runTool({ tool: "fix_pr", args: { ref: b.ticket ? String(b.ticket) : undefined, text: String(b.pr ?? b.ticket ?? ""), mode } } as any, { who, original: `fix ${mode === "ci" ? "ci" : "comments"} ${b.ticket ?? b.pr ?? ""}` } as any);
    await tick();
    return { ok: r.ok, message: r.reply ?? "" };
  }
  const { startFixFromText } = await import("../engine/prFix.js");
  const message = await startFixFromText(String(b.pr ?? ""), b.ticket ? String(b.ticket) : undefined, String(b.by ?? approver()), mode, "claude-code");
  await tick();
  return { ok: true, message };
});
r("POST", /^\/api\/review$/, async (_m, b) => {
  const { startReviewFromText } = await import("../engine/prReview.js");
  const message = await startReviewFromText(`review ${String(b.pr ?? "")}`, b.ticket ? String(b.ticket) : undefined, String(b.by ?? approver()), "claude-code");
  await tick();
  return { ok: true, message };
});
r("GET", /^\/api\/status$/, () => statusSnapshot());
r("GET", /^\/api\/tasks$/, (_m, _b, u) => tasksList(u.searchParams.get("state")?.split(","), Number(u.searchParams.get("limit") ?? 50)));
r("GET", /^\/api\/tasks\/([^/]+)$/, (m) => taskDetail(decodeURIComponent(m[1])) ?? Promise.reject(new HttpErr(404, "task not found")));
r("POST", /^\/api\/tasks\/run$/, async (_m, b) => { const t = await runTicket(String(b.key)); await tick(); return { ok: true, task: t.id, ref: t.source_ref }; });
r("POST", /^\/api\/tasks\/([^/]+)\/cancel$/, async (m) => ({ ok: !!(await cancelTask(decodeURIComponent(m[1]))) }));
r("POST", /^\/api\/tasks\/([^/]+)\/resume$/, async (m) => { const t = resumeTask(decodeURIComponent(m[1])); await tick(); return { ok: !!t, state: t?.state }; });
r("POST", /^\/api\/tasks\/([^/]+)\/refresh$/, async (m) => { const t = refreshTask(decodeURIComponent(m[1])); await tick(); return { ok: !!t, state: t?.state }; });
r("POST", /^\/api\/tasks\/([^/]+)\/start$/, async (m) => { const n = startAwaiting(decodeURIComponent(m[1])); await tick(); return { ok: n > 0, started: n }; });
r("POST", /^\/api\/approve\/([^/]+)$/, (m, b) => decideAndApply(decodeURIComponent(m[1]), "approved", b.approver ?? approver(), b.channel ?? "dashboard"));
r("POST", /^\/api\/reject\/([^/]+)$/, (m, b) => decideAndApply(decodeURIComponent(m[1]), "rejected", b.approver ?? approver(), b.channel ?? "dashboard", b.reason));
// dashboard buttons and message box: the same code as the Teams commands, echoed to Teams (api/actions.ts)
r("POST", /^\/api\/act$/, async (_m, b) => (await import("./actions.js")).runDashboardAction({ id: String(b.id ?? ""), action: b.action, text: b.text ?? b.reason ?? b.answer, value: b.value, answers: Array.isArray(b.answers) ? b.answers : undefined, key: b.key ? String(b.key) : undefined, who: b.by ?? approver(), via: b.via === "claude-code" ? "claude-code" : "dashboard" }));
r("POST", /^\/api\/message$/, async (_m, b) => (await import("./actions.js")).dashboardMessage(String(b.text ?? ""), b.by ?? approver()));
// an answer from the dashboard (or any API client) is always told in Teams, like the buttons (§8: one conversation)
r("POST", /^\/api\/answer$/, async (_m, b) => {
  const res = await answerTask(b.ref, String(b.answer ?? ""), b.by ?? approver(), b.channel ?? "dashboard");
  if (res.ok && (b.channel ?? "dashboard") === "dashboard") {
    try { const { getTask } = await import("../engine/tasks.js"); const t = b.ref ? getTask(String(b.ref)) : undefined; if (t) await (await import("./actions.js")).echoToTeams(t, `answered: ${String(b.answer ?? "").slice(0, 120)}`, res.message); } catch { /* the answer itself was applied */ }
  }
  return res;
});
r("GET", /^\/api\/inbox$/, (_m, _b, u) => inboxView(u.searchParams.get("all") === "1"));
r("POST", /^\/api\/inbox\/read$/, (_m, b) => { markInboxRead(b.task); return { ok: true }; });
// 21 Nov (Phase D): pause / resume from the dashboard are told in Teams too (the chat stays the full story)
r("POST", /^\/api\/pause$/, async (_m, b) => { pauseAll(b.until); await echoService("⏸️ From the dashboard: new work paused", "Running tasks finish their current step, then wait. Say \"resume\" to go on."); return { ok: true }; });
r("POST", /^\/api\/resume$/, async () => { resumeAll(); await tick(); await echoService("▶️ From the dashboard: new work resumed", "New work starts again."); return { ok: true }; });
// 21 Nov (Phase D): the auto-mode switch (dashboard header) – same code as "auto mode on/off" in Teams, echoed there
r("POST", /^\/api\/mode$/, async (_m, b) => {
  const mode = String(b.mode ?? "").toLowerCase();
  if (mode !== "auto" && mode !== "normal") throw new HttpErr(400, "mode must be auto or normal");
  const { setAutoMode } = await import("../policy/autoMode.js");
  const res = setAutoMode(mode, { ref: b.ref ? String(b.ref) : undefined, who: String(b.by ?? approver()), channel: "dashboard", owner: true });
  if (res.ok) await echoService(`${mode === "auto" ? "🤖" : "👤"} From the dashboard: auto mode ${mode === "auto" ? "on" : "off"}${b.ref ? ` for ${String(b.ref)}` : ""}`, res.reply);
  await tick();
  return { ok: res.ok, mode, message: res.reply };
});
r("POST", /^\/api\/poll$/, async () => { const res = await pollAll(); await tick(); return res; });
r("POST", /^\/api\/kick$/, async () => { await tick(); return { ok: true }; });
// 21 Nov (B1): before a stop / restart – no new job or step starts; answers when no step runs any more (or at the time
// limit, default 10 minutes). `aiw service stop|restart` calls it first.
r("POST", /^\/api\/drain$/, async (_m, b) => {
  const D = await import("../kernel/drain.js");
  const ms = Number(b.timeoutMs);
  const res = await D.drain(Number.isFinite(ms) && ms >= 0 ? Math.min(ms, 60 * 60_000) : D.DRAIN_TIMEOUT_MS);
  audit("service", "service.drain", undefined, res);
  return { ok: true, ...res };
});
// standing rules (directives), why an item is where it is, the item tree (dashboard + CLI over the API)
r("GET", /^\/api\/rules$/, async () => (await import("./ops.js")).rulesView());
r("POST", /^\/api\/rules$/, async (_m, b) => (await import("./ops.js")).addRule({ rule: String(b.rule ?? ""), value: b.value, ref: b.ref, scope: b.scope, until: b.until }, "dashboard"));
r("POST", /^\/api\/rules\/([^/]+)\/remove$/, async (m) => (await import("./ops.js")).removeRule(decodeURIComponent(m[1]), "dashboard"));
r("GET", /^\/api\/explain\/([^/]+)$/, async (m) => (await import("./ops.js")).explainItem(decodeURIComponent(m[1])));
r("GET", /^\/api\/items$/, async (_m, _b, u) => (await import("./ops.js")).itemsTree({ all: u.searchParams.get("all") === "1", root: u.searchParams.get("ref") ?? undefined }));
r("GET", /^\/api\/cost$/, (_m, _b, u) => cost(Number(u.searchParams.get("days") ?? 7)));
// 3.9 Shared Brain: transcript upload (M7, the page reads the file in the browser), status / sync / controls (M10)
r("POST", /^\/api\/brain\/transcript$/, async (_m, b) => (await import("../brain/shared/upload.js")).uploadTranscript(b, "dashboard"));
r("GET", /^\/api\/brain\/shared\/status$/, async (_m, _b, u) => ({ projects: await (await import("../brain/shared/controls.js")).brainStatus(undefined, { health: u.searchParams.get("health") !== "0" }) }));
r("POST", /^\/api\/brain\/shared\/sync$/, async (_m, b) => {
  const S = await import("../brain/shared/index.js");
  const ids = b.project ? [String(b.project)] : S.brainProjects();
  return { results: await Promise.all(ids.map(async (id) => ({ project: id, ...(await S.syncProject(id)) }))) };
});
// 3.9.3 (G7): the web graph link with a fresh 12 h view token (the page opens it; never logged)
r("POST", /^\/api\/brain\/shared\/graph$/, async (_m, b) => (await import("../brain/shared/project.js")).graphUrl(String(b.project ?? "")));
// 3.9.4 (O3): open the project's space in Obsidian on the host (the dashboard shows the button only there)
r("POST", /^\/api\/brain\/shared\/obsidian$/, async (_m, b) => (await import("../brain/shared/obsidian.js")).openInObsidian(String(b.project ?? "")));
r("POST", /^\/api\/brain\/shared\/read$/, async (_m, b) => {
  const R = await import("../brain/shared/reader.js");
  return { runs: b.project ? await R.runReader(String(b.project)) : await R.readAllProjects() };
});
r("POST", /^\/api\/brain\/shared\/command$/, async (_m, b) => ({ reply: (await (await import("../brain/shared/controls.js")).brainCommand(String(b.text ?? ""), "dashboard")) ?? "Not a brain command." }));
// 3.9.6: the read-only brain viewer – this computer's synced copy, through the read gateway (before the generic routes)
r("GET", /^\/api\/brain\/view\/(spaces|graph|note|search)$/, async (m, _b, u) => {
  if (!v39On("brainView")) throw new HttpErr(403, BRAIN_VIEW_OFF);
  const Knowledge = await import("../brain/shared/knowledge.js");
  if (m[1] === "spaces") return { spaces: Knowledge.viewSpaces() };
  const q = (k: string) => u.searchParams.get(k) ?? "";
  const res = m[1] === "graph" ? Knowledge.viewGraph(q("space"))
    : m[1] === "note" ? Knowledge.viewNote(q("space"), q("id"))
    : Knowledge.viewSearch(q("space"), q("q"), { kind: q("kind"), status: q("status") });
  if (!res) throw new HttpErr(404, m[1] === "note" ? "no such note in this brain" : "no such brain on this computer");
  return m[1] === "search" ? { notes: res } : res;
});
// 3.11: the "Add knowledge" page (api/knowledge.ts); the upload itself is handled before the JSON body is read
const KN = () => import("./knowledge.js");
r("GET", /^\/api\/knowledge$/, async () => (await KN()).knowledgeView());
r("GET", /^\/api\/knowledge\/doc$/, async (_m, _b, u) => (await KN()).docView(u.searchParams.get("group"), u.searchParams.get("id") ?? "", Number(u.searchParams.get("version")) || undefined));
r("POST", /^\/api\/knowledge\/doc$/, async (_m, b) => (await KN()).docAction(b, approver()));
r("POST", /^\/api\/knowledge\/rule$/, async (_m, b) => (await KN()).ruleAction(b));
r("GET", /^\/api\/knowledge\/items\/(\w+)\/changes$/, async (m, _b, u) => (await KN()).changesOf(m[1], u.searchParams.get("group"), u.searchParams.get("replaces") ?? ""));
r("POST", /^\/api\/knowledge\/items\/(\w+)\/(confirm|retry|discard)$/, async (m, b) => { const K = await KN(); return m[2] === "confirm" ? K.confirmItem(m[1], b) : m[2] === "retry" ? K.retryItem(m[1]) : K.discardItem(m[1]); });
r("GET", /^\/api\/brain\/([^/]+)$/, (m) => ({ summary: brainSummary(m[1]) }));
r("POST", /^\/api\/brain\/([^/]+)\/ask$/, (m, b) => ({ answer: askBrain(m[1], String(b.q ?? "")) }));
r("POST", /^\/api\/brain\/([^/]+)\/rebuild$/, (m) => { refreshProject(m[1]); return { ok: true }; });
r("POST", /^\/api\/brain\/([^/]+)\/onboard$/, async (m, b) => onboardProject(m[1], { useAi: b.ai !== false, full: !!b.full }).then((x) => ({ files: x.map.files.length, facts: x.facts, tokens: x.tokens, mode: x.mode })));
r("POST", /^\/api\/brain\/([^/]+)\/confirm$/, (m) => ({ confirmed: confirmBrain(m[1]) }));
r("POST", /^\/api\/connect\/([a-z]+)$/, async (m, b) => {
  if (!PROVIDERS.includes(m[1] as Provider)) throw new HttpErr(400, "unknown provider");
  return connect(m[1] as Provider, b);
});
r("DELETE", /^\/api\/connect\/([a-z]+)$/, (m) => { disconnect(m[1] as Provider); return { ok: true }; });
r("GET", /^\/api\/slack-manifest$/, () => SLACK_APP_MANIFEST);
r("GET", /^\/api\/bench$/, async () => { const B = await import("../bench/benchmark.js"); return { text: B.renderBaseline(B.baselineReport()) }; });
r("GET", /^\/api\/projects\/([^/]+)\/env$/, async (m, _b, u) => {
  const { getProject } = await import("../core/config.js");
  const p = getProject(decodeURIComponent(m[1]));
  if (!p) throw new HttpErr(404, "project not found");
  const E = await import("../engine/envDoctor.js");
  const res = await E.checkEnvironment(p.local.path, { project: p, force: true, smoke: u.searchParams.get("smoke") === "1" });
  return { ...res, report: E.envReport(res) };
});
// Live dashboard data (read-only): overview, needs, working, board, timeline, agents, timers, connections, feed
for (const [m, re, h] of dashboardRoutes) r(m, re, h);

export const BRAIN_VIEW_OFF = "The brain view is switched off (workflow.v39.brainView).";

class HttpErr extends Error { constructor(public status: number, msg: string) { super(msg); } }

/** One short Teams line about a service-wide change made on the dashboard. Never throws. */
async function echoService(title: string, body: string): Promise<void> {
  try { const { notify } = await import("../notify/router.js"); await notify({ kind: "info", dedupeKey: `dash-svc:${Date.now()}`, title, body }); } catch { /* the change already happened */ }
}

/**
 * The session token for this start: the saved one (Windows credential vault), or a new one when there is none.
 * 21 Nov: kept across restarts so the dashboard link stays the same – before, every start made a new one and every
 * bookmark broke. `aiw dashboard --new-token` saves a fresh one (old links and browser sign-ins stop working).
 */
export function persistentSessionToken(): string {
  const token = getSecret("api.sessionToken") || randomToken();
  setSecret("api.sessionToken", token);
  return token;
}

/** The dashboard's sign-in cookie: the session token, kept by this browser for a year (never readable by scripts). */
export const SESSION_COOKIE = "aiw_session";
const sessionCookie = (token: string) => `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`;
const pageLogin = (host: string) => `<h1>Open the dashboard once with <code>aiw dashboard</code></h1><p>After that, <code>http://${host.replace(/[^\w.:-]/g, "")}/</code> opens it directly in this browser.</p>`;

/** One cookie's value from the request (undefined when absent). */
export function cookieOf(req: http.IncomingMessage, name: string): string | undefined {
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) { try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return undefined; } }
  }
  return undefined;
}

export function startApiServer(port: number, token: string): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status: number, body: any, type = "application/json") => {
      res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
        "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'" });
      res.end(type === "application/json" ? JSON.stringify(body) : body);
    };
    try {
      // Pages: the token comes once in the query string ("aiw dashboard"); 21 Nov: it is then kept in a cookie (HttpOnly,
      // SameSite=Strict, this computer only) and the address loses it – http://127.0.0.1:<port>/ is the one link to keep.
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/brain" || url.pathname.startsWith("/connect/"))) {
        const host = String(req.headers.host ?? "");
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return send(403, "<h1>Open the dashboard on this computer</h1>", "text/html");   // DNS-rebinding guard
        const given = url.searchParams.get("t");
        if (given !== null) {
          if (given !== token) return send(401, pageLogin(host), "text/html");
          url.searchParams.delete("t");
          res.writeHead(302, { "Set-Cookie": sessionCookie(token), Location: `${url.pathname}${url.search}`, "Cache-Control": "no-store" });
          return res.end();
        }
        if (cookieOf(req, SESSION_COOKIE) !== token) return send(401, pageLogin(host), "text/html");
        if (url.pathname === "/") {
          const html = webPage(token);                         // the live dashboard (service/web); old page if it is missing
          if (!html) return send(200, dashboardHtml(token), "text/html");
          res.writeHead(200, webHeaders("text/html; charset=utf-8"));
          return res.end(html);
        }
        if (url.pathname === "/brain") {                       // 3.9.6: the brain viewer
          if (!v39On("brainView")) return send(403, `<h1>${BRAIN_VIEW_OFF}</h1>`, "text/html");
          const html = webPage(token, "brain.html");
          if (!html) return send(404, "<h1>The brain view is missing from this install</h1>", "text/html");
          res.writeHead(200, webHeaders("text/html; charset=utf-8"));
          return res.end(html);
        }
        return send(200, connectHtml(url.pathname.split("/")[2], token), "text/html");
      }
      // Static files of the dashboard (scripts, styles): no data in them, so no token (a <script src> cannot send one).
      if (req.method === "GET" && url.pathname.startsWith("/web/")) {
        const host = String(req.headers.host ?? "");
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return send(403, { error: "bad host" });
        const a = webAsset(url.pathname);
        if (!a) return send(404, { error: "not found" });
        res.writeHead(200, webHeaders(a.type));
        return res.end(a.body);
      }
      // Live updates (Server-Sent Events): EventSource cannot send headers, so the stream checks ?t= itself.
      if (req.method === "GET" && url.pathname === "/api/stream") { handleStream(req, res, token, { snapshot: overviewSnapshot }); return; }
      if (!url.pathname.startsWith("/api/")) return send(404, { error: "not found" });
      if (req.headers["x-aiw-token"] !== token) return send(401, { error: "missing or invalid session token" });
      const host = String(req.headers.host ?? "");
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return send(403, { error: "bad host" });   // DNS-rebinding guard
      // 3.11: a file is streamed to disk (up to 30 MB); every other call keeps the 1 MB limit
      if (req.method === "POST" && url.pathname === "/api/knowledge/upload") {
        try { return send(200, await (await KN()).receiveUpload(req, url, approver())); }
        catch (e: any) { res.setHeader("Connection", "close"); res.once("finish", () => req.destroy()); throw e; }
      }
      const body = await readBody(req);
      for (const [method, re, h] of routes) {
        const m = url.pathname.match(re);
        if (m && method === req.method) return send(200, (await h(m, body, url)) ?? { ok: true });
      }
      send(404, { error: "no such endpoint" });
    } catch (e: any) {
      logger.error("api error", { path: url.pathname, error: e.message });
      send(typeof e?.status === "number" ? e.status : 500, { error: e.message });
    }
  });
  return new Promise((resolve, reject) => {
    const tryListen = (p: number, attemptsLeft: number) => {
      const onError = (err: any) => {
        server.off("listening", onListening);
        if (err.code === "EADDRINUSE" && attemptsLeft > 0) tryListen(p + 1, attemptsLeft - 1);   // pick a free port automatically
        else reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const port = (server.address() as { port: number }).port;          // the port actually bound
        audit("service", "api.listen", undefined, { port });
        resolve({ server, port });
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(p, "127.0.0.1");
    };
    tryListen(port, 20);
  });
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 1_000_000) { reject(new HttpErr(413, "body too large")); req.destroy(); } });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new HttpErr(400, "invalid JSON")); } });
  });
}
