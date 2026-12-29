/**
 * 29 Dec 2026: a "Needs you" card with whole-sentence answers showed its text one letter per line – the buttons beside the
 * text took all the width. The real dashboard page is opened in a real browser (Chrome or Edge, headless) with long texts,
 * at laptop, tablet and phone widths, in every view: no text may be squeezed and no card may be wider than its place.
 */
import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { webPage, webAsset, webDir } from "../api/web.js";
import { dashboardRoutes, overview, type NeedItem } from "../api/dashboardData.js";
import { createTask } from "../engine/tasks.js";

const BROWSER = [process.env.AIW_TEST_BROWSER, ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean)
  .flatMap((d) => [path.join(d!, "Google/Chrome/Application/chrome.exe"), path.join(d!, "Microsoft/Edge/Application/msedge.exe")]),
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
  .find((p) => p && fs.existsSync(p));

const LONG = "After 2 rounds the independent checkers still find the same problem in the shared checkout component, so I need your decision before I go on";
const act = (label: string) => ({ label, method: "POST" as const, path: "/api/act", body: {} });
const need = (id: string, kind: NeedItem["kind"], o: Partial<NeedItem>): NeedItem => ({ id, kind, taskId: "x", ref: "ABC-155", title: LONG, detail: LONG, options: [], at: new Date().toISOString(), ...o }) as NeedItem;
const NEEDS: NeedItem[] = [
  need("1", "question", { recommended: 0, options: [act(`Keep the current behaviour. ${LONG}`), act(`Change it everywhere. ${LONG}`), act("Stop")], freeText: act("Other") }),
  need("2", "question", { questions: [{ question: LONG, options: [LONG, "No"] }, { question: LONG, options: [] }], answerAll: act("Send"), options: [act("Answer the questions")] }),
  need("3", "approval", { title: "Raise the PR?", options: [act("Yes, raise it"), act("No")], recommended: 0 }),
  need("4", "problem", { title: "x".repeat(300), detail: "https://example.com/" + "a".repeat(200), options: [act("y".repeat(200))] }),
  need("6", "question", { title: `${LONG}. `.repeat(40), detail: "", options: [act("Yes")] }),
  need("5", "start", { title: "Start?", detail: "", options: [] }),
];
const OLD_CSS = ".need{grid-template-columns:auto minmax(0,1fr) auto!important}.need .acts{grid-column:auto!important}.opt{max-width:none!important}";
const WIDTHS = [1600, 1309, 1101, 1000, 861, 600, 360];
const VIEWS = ["overview", "tickets", "scopes", "agents", "background", "knowledge", "connections"];

/** Runs in the browser: opens each page in a frame of each width and reports squeezed or overflowing texts. */
const MEASURE = `
const jobs = ${JSON.stringify([...WIDTHS.map((w) => ({ w, view: "overview" })), ...VIEWS.slice(1).flatMap((view) => [1309, 360].map((w) => ({ w, view }))), { w: 1309, view: "overview", old: true }])};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const out = [];
  await Promise.all(jobs.map(async (j) => {
    const f = document.createElement('iframe'); f.style.cssText = 'height:900px;border:0;width:' + j.w + 'px';
    f.src = '/' + (j.old ? '?old=1' : '') + '#' + j.view; document.body.appendChild(f);
    let d; for (let i = 0; i < 600; i++) { await sleep(50); d = f.contentDocument; if (d && d.querySelector(j.view === 'overview' ? '.need' : '#view > *') && [...d.querySelectorAll('main *')].some((e) => e.getClientRects().length && [...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim().length >= 15))) break; }
    await sleep(300);
    const texts = [], bad = []; const W = f.contentWindow;
    // a page-long question shows its start only; opened, it is all there
    if (j.view === 'overview') {
      const row = d.querySelector('[data-need-row="6"]'), more = row.querySelector('details.more');
      if (!more || row.getBoundingClientRect().height > 420) bad.push('long question fills the page: ' + Math.round(row.getBoundingClientRect().height) + ' px');
      else { more.open = true; if (!more.lastElementChild.getClientRects().length || more.lastElementChild.textContent.length < 4000) bad.push('Show all shows less than the whole question'); }
    }
    if (W.innerWidth !== j.w) bad.push('frame is ' + W.innerWidth);
    // a live update may redraw the page at this moment: measure again until it shows something
    for (let k = 0; k < 40 && !texts.length; k++) { if (k) await sleep(250); d = f.contentDocument;
    for (const el of d.querySelectorAll('main *')) {
      const s = W.getComputedStyle(el); if (!el.getClientRects().length || s.visibility === 'hidden' || el.closest('.sr-only')) continue;
      for (const n of el.childNodes) {
        const t = n.nodeType === 3 ? n.data.trim() : ''; if (t.length < 15) continue;
        const r = d.createRange(); r.selectNodeContents(n);
        const lines = new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size;
        texts.push(t.length); if (t.length / lines < 6) bad.push('squeezed: ' + el.className + ' "' + t.slice(0, 30) + '" on ' + lines + ' lines');
      }
    } }
    for (const el of d.querySelectorAll('.need, .need *')) if (el.getClientRects().length && el.getBoundingClientRect().right > d.querySelector('.needs').getBoundingClientRect().right + 1) bad.push('too wide: ' + el.className);
    out.push({ ...j, texts: texts.length, needs: d.querySelectorAll('.need').length, bad: [...new Set(bad)].slice(0, 5) });
  }));
  await fetch('/measured', { method: 'POST', body: JSON.stringify(out) });
})().catch((e) => fetch('/measured', { method: 'POST', body: JSON.stringify({ error: String(e && e.stack || e) }) }));`;

test("dashboard: long texts stay readable at every width and in every view", { skip: BROWSER ? false : "no Chrome or Edge on this computer", timeout: 60_000 }, async () => {
  createTask({ projectId: "p", source: "jira", sourceRef: "ABC-1", title: LONG, kind: "assigned", state: "FAILED" });
  let done!: (v: any) => void; const measured = new Promise<any>((r) => { done = r; });
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const send = (s: number, type: string, b: string | Buffer) => { res.writeHead(s, { "content-type": type }); res.end(b); };
    try {
      if (u.pathname === "/measured") { let raw = ""; for await (const c of req) raw += c; send(200, "text/plain", "ok"); return done(JSON.parse(raw)); }
      if (u.pathname === "/measure") return send(200, "text/html", `<!doctype html><body><script>${MEASURE}</script>`);
      if (u.pathname === "/") return send(200, "text/html; charset=utf-8", webPage("t")!.replace("</head>", u.searchParams.has("old") ? `<style>${OLD_CSS}</style></head>` : "</head>"));
      if (u.pathname.startsWith("/web/")) { const a = webAsset(u.pathname); return a ? send(200, a.type, a.body) : send(404, "text/plain", ""); }
      if (u.pathname === "/api/overview") return send(200, "application/json", JSON.stringify({ ...overview(), needs: NEEDS }));
      for (const [m, re, h] of dashboardRoutes) { const x = m === req.method && u.pathname.match(re); if (x) return send(200, "application/json", JSON.stringify(await h(x, {}, u))); }
      send(404, "application/json", "{}");
    } catch (e: any) { send(500, "application/json", JSON.stringify({ error: e.message })); }
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-layout-"));
  const b = spawn(BROWSER!, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--window-size=1700,1000", `--user-data-dir=${profile}`,
    `http://127.0.0.1:${(srv.address() as AddressInfo).port}/measure`], { windowsHide: true, stdio: "ignore" });
  let timer: NodeJS.Timeout | undefined;
  try {
    const r = await Promise.race([measured, new Promise((_, no) => { b.once("error", no); timer = setTimeout(() => no(new Error("the browser did not answer in 45 s")), 45_000); })]) as any;
    assert.ok(Array.isArray(r), JSON.stringify(r));
    // the measuring itself is proven: with the old layout it must report the bug
    const old = r.find((x: any) => x.old);
    assert.ok(old.bad.some((x: string) => x.startsWith("squeezed")), `the old layout must be caught: ${JSON.stringify(old)}`);
    const now = r.filter((x: any) => !x.old);
    assert.equal(now.length, WIDTHS.length + (VIEWS.length - 1) * 2);
    for (const x of now) { assert.ok(x.texts > 0, `${x.view} ${x.w}: nothing shown`); if (x.view === "overview") assert.equal(x.needs, NEEDS.length); assert.deepEqual(x.bad, [], `${x.view} at ${x.w} px`); }
  } finally {
    clearTimeout(timer);
    const gone = new Promise((x) => b.once("exit", x)); b.kill(); if (b.exitCode === null && b.pid) await Promise.race([gone, new Promise((x) => setTimeout(x, 3000))]);
    srv.closeAllConnections(); await new Promise<void>((x) => srv.close(() => x()));
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* own temp folder; a file may still be held */ }
  }
});

test("dashboard: the answer buttons never share a row with the card's text (checked without a browser)", () => {
  const css = fs.readFileSync(path.join(webDir(), "app.css"), "utf8");
  const cols = [...css.matchAll(/\.need\{[^}]*grid-template-columns:([^;}]+)/g)].map((m) => m[1].trim());
  assert.deepEqual(cols, ["auto minmax(0,1fr)"]);
  assert.match(css, /\.need \.acts\{grid-column:2;/);
});
