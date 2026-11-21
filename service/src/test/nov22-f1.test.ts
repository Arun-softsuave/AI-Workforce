import { testHome } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { saveSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, getProject, type Settings } from "../core/config.js";
import { scanRepo, compareContract, compareSides, changedRoutes, diffHunks, normPath, pathsMatch, resourceOf, isEventName, loadSnapshot, snapshotText } from "../engine/contractScan.js";
import { createTask, getTask, updateTask, mergeData } from "../engine/tasks.js";
import { relatedAcross, specIds } from "../engine/overlap.js";
import { crossContractCheck, routeChoiceIssues, answerChoice, staticAcross, blockingIssues } from "../engine/steps/crossContract.js";
import { getPlaybook } from "../engine/playbooks.js";
import { STEPS, type StepCtx } from "../engine/steps.js";
import { parseProbeLines, missingControls, breakpointsOf, viewportsFor, viewOf, VIEWPORTS } from "../engine/viewports.js";
import { SETTLE_HELPER, shotFiles } from "../engine/screenshots.js";
import { judgeCriterion, refExists, criteriaStatus, staticEvidence } from "../engine/evidence.js";
import { AGENTS } from "../agents/catalog.js";

// 1.3 F0 + F1: a backend ticket put its new logic on an action route while the frontend ticket (another repository,
// another ticket) saved through a plain PATCH route; the frontend also read fields and listened for an event the backend
// never produced. The static scan finds all three from the code alone, with file:line evidence.

void testHome;
const S = (): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as Settings);
saveSettings(S());

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (dir: string, files: Record<string, string>) => {
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); }
};
/** A git repository with a base commit and a branch commit on top; returns the folder and the base sha. */
export function fakeRepo(name: string, base: Record<string, string>, branch: Record<string, string> = {}): { dir: string; baseSha: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `aiw-f1-${name}-`));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "dev@example.com");
  git(dir, "config", "user.name", "Dev");
  write(dir, base);
  git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", "base");
  const baseSha = git(dir, "rev-parse", "HEAD");
  if (Object.keys(branch).length) {
    git(dir, "checkout", "-q", "-b", "feature");
    write(dir, branch);
    git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", "change");
  }
  return { dir, baseSha };
}

// ------------------------------------------------------------------ fixtures: a FastAPI backend and a fetch-based frontend

export const BACKEND_BASE: Record<string, string> = {
  "app/main.py": `from fastapi import FastAPI
from app.api import records

app = FastAPI()
app.include_router(records.router, prefix="/api/v1")
`,
  "app/api/records.py": `from fastapi import APIRouter
from app.schemas import RecordOut, FieldOut
from app.services import ledger

router = APIRouter(prefix="/records")


@router.get("/{record_id}", response_model=RecordOut)
async def get_record(record_id: int):
    return ledger.load(record_id)


@router.patch("/{record_id}/fields/{field}", response_model=FieldOut)
async def update_field(record_id: int, field: str, body: dict):
    return ledger.set_field(record_id, field, body["value"])


@router.post("/{record_id}/correct", response_model=FieldOut)
async def correct(record_id: int, body: dict):
    return ledger.correct_record(record_id, body["field"], body["value"], body["reason"])
`,
  "app/schemas.py": `from pydantic import BaseModel


class FieldOut(BaseModel):
    field: str
    value: str
    reason: str | None = None


class RecordOut(BaseModel):
    id: int
    title: str
    fields: list[FieldOut]
`,
  "app/services/ledger.py": `def load(record_id):
    return {"id": record_id, "title": "x", "fields": []}


def set_field(record_id, field, value):
    return {"field": field, "value": value}


def correct_record(record_id, field, value, reason):
    return {"field": field, "value": value, "reason": reason}
`,
  "tests/test_records.py": "def test_x():\n    assert True\n",
};
/** The backend ticket: new logic (history rows) – only on the action route's service function. */
export const BACKEND_BRANCH: Record<string, string> = {
  "app/services/ledger.py": `def load(record_id):
    return {"id": record_id, "title": "x", "fields": []}


def set_field(record_id, field, value):
    return {"field": field, "value": value}


def correct_record(record_id, field, value, reason):
    write_history(record_id, field, value, reason)
    return {"field": field, "value": value, "reason": reason}


def write_history(record_id, field, value, reason):
    return None
`,
};

export const FRONTEND_BASE: Record<string, string> = {
  "package.json": JSON.stringify({ name: "web", dependencies: { next: "14.0.0", react: "18.0.0" } }),
  "src/lib/api.ts": `const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000/api/v1";

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(\`\${API_BASE}\${path}\`, { ...init, headers: { "Content-Type": "application/json" } });
  return res.json() as Promise<T>;
}
`,
  "src/lib/records.ts": `import { apiFetch } from "./api";

export interface FieldValue { field: string; value: string; reason?: string }
export interface RecordView { id: number; title: string; fields: FieldValue[] }

export function getRecord(id: number): Promise<RecordView> {
  return apiFetch(\`/records/\${id}\`);
}
`,
};
/** The frontend ticket: the edit pencil saves through PATCH, reads fields and an event nothing produces. */
export const FRONTEND_BRANCH: Record<string, string> = {
  "src/lib/records.ts": `import { apiFetch } from "./api";

export interface FieldValue { field: string; value: string; reason?: string }
export interface RecordView { id: number; title: string; fields: FieldValue[] }
export interface FieldEdit { field: string; value: string; reason?: string; editedBy: string; historyCount: number }

export function getRecord(id: number): Promise<RecordView> {
  return apiFetch(\`/records/\${id}\`);
}

export function saveField(id: number, field: string, value: string, reason: string): Promise<FieldEdit> {
  return apiFetch(\`/records/\${id}/fields/\${field}\`, { method: "PATCH", body: JSON.stringify({ value, reason }) });
}
`,
  "src/components/FieldEditor.tsx": `import { saveField } from "../lib/records";
import { socket } from "../lib/socket";

export function FieldEditor({ id }: { id: number }) {
  socket.on("record.history_updated", () => refresh());
  const onSave = async () => { const r = await saveField(id, "price", "1", "typo"); console.log(r.editedBy, r.historyCount); };
  return <button onClick={onSave}>Edit</button>;
}
function refresh() {}
`,
  "src/lib/socket.ts": "export const socket: any = { on() {} };\n",
};

test("paths: params and prefixes are normalised; the resource of a route", () => {
  assert.equal(normPath("/records/{record_id}/fields/{field}"), "/records/{}/fields/{}");
  assert.equal(normPath("/records/:id/fields/:field"), "/records/{}/fields/{}");
  assert.equal(normPath("/records/${id}/fields/${f}?x=1"), "/records/{}/fields/{}");
  assert.equal(normPath("records/<int:pk>/"), "/records/{}");
  assert.equal(normPath("/api/records/[id]"), "/api/records/{}");
  assert.equal(normPath("http://localhost:8000/api/v1/x/"), "/api/v1/x");
  assert.ok(pathsMatch("/records/{}", "/api/v1/records/{}"), "a generic API prefix on one side");
  assert.ok(pathsMatch("/svc/records/{}", "/records/{}", ["/svc"]), "a prefix the code declares");
  assert.ok(!pathsMatch("/other/records/{}", "/records/{}"), "an unknown prefix is not ignored");
  assert.ok(!pathsMatch("/records/{}/fields/{}", "/api/v1/records/{}/correct"));
  assert.equal(resourceOf("/api/v1/records/{}/correct"), "/records/{}");
  assert.ok(isEventName("record.history_updated") && isEventName("recordUpdated") && !isEventName("click") && !isEventName("SET_USER") && !isEventName("connect_error"));
});

test("FastAPI producer: routes with router + include prefixes, response fields from the model, handler lines", () => {
  const be = fakeRepo("be", BACKEND_BASE);
  const s = scanRepo(be.dir, "backend");
  const byKey = new Map(s.routes.map((r) => [`${r.method} ${r.path}`, r]));
  assert.ok(byKey.has("GET /api/v1/records/{}"), [...byKey.keys()].join(", "));
  const patch = byKey.get("PATCH /api/v1/records/{}/fields/{}")!;
  assert.ok(patch, "the PATCH route");
  assert.equal(patch.file, "app/api/records.py");
  assert.equal(patch.handler, "update_field");
  assert.deepEqual(patch.fields.sort(), ["field", "reason", "value"]);
  assert.ok(byKey.get("POST /api/v1/records/{}/correct"));
  assert.ok(!s.routes.some((r) => r.file.startsWith("tests/")), "test files are not producers");
});

test("frontend consumer: the api-client wrapper, its base URL, methods and the fields its types expect", () => {
  const fe = fakeRepo("fe", FRONTEND_BASE, FRONTEND_BRANCH);
  const s = scanRepo(fe.dir, "frontend");
  const save = s.calls.find((c) => c.method === "PATCH");
  assert.ok(save, JSON.stringify(s.calls));
  assert.equal(save!.path, "/records/{}/fields/{}");
  assert.equal(save!.typeName, "FieldEdit");
  assert.deepEqual(save!.fields.map((f) => f.name), ["field", "value", "reason", "editedBy", "historyCount"]);
  assert.ok(s.calls.some((c) => c.method === "GET" && c.path === "/records/{}" && c.typeName === "RecordView"));
  assert.ok(s.prefixes.includes("/api/v1"), "the client base URL is a known prefix");
  assert.ok(s.listens.some((l) => l.name === "record.history_updated" && l.file === "src/components/FieldEditor.tsx"));
});

test("compareContract: the route mismatch, the orphan fields and the orphan event – each with file:line evidence", () => {
  const be = fakeRepo("be", BACKEND_BASE, BACKEND_BRANCH);
  const fe = fakeRepo("fe", FRONTEND_BASE, FRONTEND_BRANCH);
  const p = scanRepo(be.dir, "backend"), c = scanRepo(fe.dir, "frontend");
  const hunks = diffHunks(be.dir, be.baseSha);
  const changed = changedRoutes(p, hunks);
  assert.deepEqual(changed.map((r) => `${r.method} ${r.path}`), ["POST /api/v1/records/{}/correct"], "only the action route carries the new logic");
  const r = compareContract(p, c, { changedRoutes: changed, changedFiles: { producer: [...hunks.keys()], consumer: [...diffHunks(fe.dir, fe.baseSha).keys()] } });
  const kinds = r.issues.map((x) => `${x.kind}:${x.name}:${x.severity}`).sort();
  assert.deepEqual(kinds, [
    "orphan_event:record.history_updated:blocker",
    "orphan_field:editedBy:blocker",
    "orphan_field:historyCount:blocker",
    "route_mismatch:POST /api/v1/records/{}/correct:blocker",
  ]);
  const rm = r.issues.find((x) => x.kind === "route_mismatch")!;
  assert.match(rm.message, /New logic is not on the route the UI uses/);
  assert.match(rm.message, /PATCH \/records\/\{\}\/fields\/\{\} \(frontend:src\/lib\/records\.ts:\d+\)/);
  assert.match(rm.producerRef!, /^backend:app\/api\/records\.py:\d+$/);
  for (const x of r.issues) assert.ok(x.evidence.length && x.evidence.every((e) => /:\d+/.test(e)), `evidence with file:line: ${x.evidence.join(" | ")}`);
});

test("compareContract: no claim without strong evidence – both routes changed, a field the backend has, an unchanged call", () => {
  // the backend ticket ALSO put the logic on the PATCH route → no route mismatch
  const both = { ...BACKEND_BRANCH, "app/api/records.py": BACKEND_BASE["app/api/records.py"].replace("return ledger.set_field(record_id, field, body[\"value\"])", "ledger.write_history(record_id, field, body[\"value\"], None)\n    return ledger.set_field(record_id, field, body[\"value\"])") };
  const be = fakeRepo("be", BACKEND_BASE, both);
  const fe = fakeRepo("fe", FRONTEND_BASE, { ...FRONTEND_BRANCH, "src/lib/records.ts": FRONTEND_BRANCH["src/lib/records.ts"].replace("; editedBy: string; historyCount: number", "") , "src/components/FieldEditor.tsx": "export const x = 1;\n" });
  const p = scanRepo(be.dir, "backend"), c = scanRepo(fe.dir, "frontend");
  const hunks = diffHunks(be.dir, be.baseSha);
  const r = compareContract(p, c, { changedRoutes: changedRoutes(p, hunks), changedFiles: { producer: [...hunks.keys()], consumer: [...diffHunks(fe.dir, fe.baseSha).keys()] } });
  assert.deepEqual(r.issues.filter((x) => x.severity !== "minor"), []);
  // a frontend that reaches none of the backend's routes makes no claim at all
  const other = fakeRepo("fe2", { "src/x.ts": "export const go = () => fetch(\"/elsewhere/thing\", { method: \"POST\" });\n" });
  assert.deepEqual(compareContract(p, scanRepo(other.dir, "other")).issues, []);
});

test("compareSides: works out producer and consumer, stores both snapshots for the broker", () => {
  upsertProject(normaliseProject({ id: "f1-backend", github: { repo: "acme/f1-backend", baseBranch: "main" }, local: { path: os.tmpdir() }, roles: ["developer"] }));
  const be = fakeRepo("be", BACKEND_BASE, BACKEND_BRANCH);
  const fe = fakeRepo("fe", FRONTEND_BASE, FRONTEND_BRANCH);
  const r = compareSides({ dir: fe.dir, label: "frontend", baseSha: fe.baseSha, projectId: "f1-frontend" }, { dir: be.dir, label: "backend", baseSha: be.baseSha, projectId: "f1-backend" });
  assert.equal(r.producer, "backend");
  assert.equal(r.consumer, "frontend");
  assert.ok(r.issues.some((x) => x.kind === "route_mismatch"));
  const snap = loadSnapshot("f1-backend", git(be.dir, "rev-parse", "HEAD"));
  assert.ok(snap?.routes?.some((x: any) => x.method === "PATCH" && x.path === "/api/v1/records/{}/fields/{}"), JSON.stringify(snap));
  assert.match(snapshotText(snap), /route PATCH \/api\/v1\/records\/\{\}\/fields\/\{\} \(app\/api\/records\.py:\d+\)/);
  void getProject;
});

test("Express and Next.js producers: routers mounted with a prefix, route.ts handlers, pages/api", () => {
  const ex = fakeRepo("ex", {
    "package.json": JSON.stringify({ name: "api", dependencies: { express: "^4" } }),
    "src/server.js": "const express = require('express');\nconst records = require('./routes/records');\nconst app = express();\napp.use('/api/records', records);\napp.listen(3001);\n",
    "src/routes/records.js": "const express = require('express');\nconst router = express.Router();\nrouter.get('/:id', (req, res) => res.json({ id: req.params.id, title: 't' }));\nrouter.patch('/:id/fields/:field', async (req, res) => { res.json({ field: req.params.field, value: req.body.value }); });\nrouter.post('/:id/correct', (req, res) => res.json({ ok: true }));\nmodule.exports = router;\n",
  });
  const s = scanRepo(ex.dir, "api");
  const keys = s.routes.map((r) => `${r.method} ${r.path}`).sort();
  assert.deepEqual(keys, ["GET /api/records/{}", "PATCH /api/records/{}/fields/{}", "POST /api/records/{}/correct"]);
  assert.deepEqual(s.routes.find((r) => r.method === "PATCH")!.fields.sort(), ["field", "value"]);
  assert.equal(s.calls.length, 0, "the server's own route declarations are not calls");

  const nx = fakeRepo("nx", {
    "package.json": JSON.stringify({ name: "web", dependencies: { next: "14" } }),
    "src/app/api/records/[id]/route.ts": "import { NextResponse } from 'next/server';\nexport async function GET() { return NextResponse.json({ id: 1, title: 'x' }); }\nexport async function PATCH(req: Request) { return NextResponse.json({ ok: true }); }\n",
    "src/app/(admin)/api/stats/route.ts": "export const GET = async () => Response.json({ total: 1 });\n",
    "pages/api/health.ts": "export default function handler(req: any, res: any) { if (req.method === 'GET') res.json({ ok: true }); }\n",
    "src/app/records/page.tsx": "export default async function Page() { const r = await fetch('/api/records/1', { method: 'PATCH' }); return null; }\n",
  });
  const n = scanRepo(nx.dir, "web");
  const nk = n.routes.map((r) => `${r.method} ${r.path}`).sort();
  assert.deepEqual(nk, ["GET /api/health", "GET /api/records/{}", "GET /api/stats", "PATCH /api/records/{}"]);
  assert.ok(n.calls.some((c) => c.method === "PATCH" && c.path === "/api/records/1"));
  // the frontend's own API routes count as producers: its call matches, nothing is reported
  assert.deepEqual(compareContract(n, n).issues, []);
});

// ------------------------------------------------------------------ F1: related tickets and the cross-contract step

const TEST_CMD = "node -e \"process.exit(0)\"";
let n = 0;
/** Two projects of one product (same group) and a ticket in each, both building, both under the same epic. */
function pairedTickets(opts: { frontendBranch?: Record<string, string>; parent?: boolean } = {}) {
  const g = `shop${++n}`;
  const be = fakeRepo("be", BACKEND_BASE, BACKEND_BRANCH);
  const fe = fakeRepo("fe", FRONTEND_BASE, opts.frontendBranch ?? FRONTEND_BRANCH);
  upsertProject(normaliseProject({ id: `${g}-api`, group: g, jira: { site: "x", keys: ["KAN"] }, github: { repo: `acme/${g}-api`, baseBranch: "main" }, local: { path: be.dir, testCommand: TEST_CMD }, roles: ["developer"] }));
  upsertProject(normaliseProject({ id: `${g}-web`, group: g, jira: { site: "x", keys: ["KAN"] }, github: { repo: `acme/${g}-web`, baseBranch: "main" }, local: { path: fe.dir, testCommand: TEST_CMD }, roles: ["developer"] }));
  const parentKey = opts.parent === false ? undefined : "KAN-1";
  const mk = (projectId: string, key: string, title: string, dir: string, baseSha: string) => {
    const t = createTask({ projectId, source: "jira", sourceId: `jira:${key}`, sourceRef: key, title, kind: "ticket", state: "RUNNING",
      data: { ticket: { key, title, description: title, ...(parentKey ? { parentKey } : {}) }, baseSha, plan: { summary: title, steps: [], files: [] } } });
    updateTask(t.id, { worktree: dir, branch: "feature", playbook: "dev-feature" } as any);
    return getTask(t.id)!;
  };
  const api = mk(`${g}-api`, `KAN-${100 + n * 2}`, "Write history rows when a record is corrected", be.dir, be.baseSha);
  const web = mk(`${g}-web`, `KAN-${101 + n * 2}`, "Edit pencil on the record page", fe.dir, fe.baseSha);
  return { g, be, fe, api, web };
}

function ctxFor(taskId: string, agent: (name: string, prompt: string, opts: any) => any = () => ({ pass: true, summary: "fits", issues: [], criteria: [] })) {
  const calls: { name: string; prompt: string }[] = [];
  const ctx: any = {
    project: getProject(getTask(taskId)!.project_id)!, settings: S(), runner: undefined, params: {}, usage: { tokensIn: 0, tokensOut: 0, cost: 0, agents: [] },
    agent: async (name: string, prompt: string, o: any) => { calls.push({ name, prompt }); return { ok: true, text: "", data: agent(name, prompt, o), tokensIn: 0, tokensOut: 0, costUsd: 0 }; },
    save: (patch: Record<string, any>) => { ctx.task = mergeData(taskId, patch); return ctx.task; },
  };
  ctx.task = getTask(taskId)!;
  return { ctx: ctx as StepCtx, calls };
}

test("relatedAcross: the paired repository's ticket under the same epic, with why; nothing across unrelated tickets", () => {
  const p = pairedTickets();
  const hits = relatedAcross(p.web);
  assert.deepEqual(hits.map((h) => h.id), [p.api.id]);
  assert.match(hits[0].why.join(" "), /same epic KAN-1/);
  assert.equal(hits[0].worktree, p.be.dir);
  assert.equal(hits[0].owner, "me");
  // no shared epic, link, spec id or title words → not related; the route hint still finds it
  const q = pairedTickets({ parent: false });
  assert.deepEqual(relatedAcross(q.web), []);
  const viaRoute = relatedAcross(q.web, { routes: (h) => (h.id === q.api.id ? "touches the same route" : undefined) });
  assert.deepEqual(viaRoute.map((h) => h.why[0]), ["touches the same route"]);
  assert.deepEqual(specIds("Implements FR-025 and KAN-12 (see [US-3])", ["KAN"]), ["FR-025", "US-3"]);
});

test("cross_contract_check: nothing related → ok at once, no model call", async () => {
  const q = pairedTickets({ parent: false });
  const { ctx, calls } = ctxFor(q.api.id);
  const r = await crossContractCheck(ctx);
  assert.equal(r.status, "ok");
  assert.match((r as any).note, /no related tickets/);
  assert.equal(calls.length, 0);
});

test("cross_contract_check: their side (our own related ticket) gets a request; this ticket waits for their code to move", async () => {
  const p = pairedTickets();
  const { ctx, calls } = ctxFor(p.api.id);
  const r = await crossContractCheck(ctx);
  assert.equal(r.status, "later", JSON.stringify(r));
  assert.equal((r as any).waitsOn, p.web.id, "woken when the frontend ticket moves");
  assert.ok(calls.some((c) => c.name === "integration-reviewer" && /Static findings from a code scan/.test(c.prompt) && /New logic is not on the route the UI uses/.test(c.prompt)), "the reviewer gets the scan as evidence");
  const fb: string[] = getTask(p.web.id)!.data.feedback ?? [];
  assert.equal(fb.length, 1);
  assert.match(fb[0], /New logic is not on the route the UI uses/);
  assert.match(fb[0], /"editedBy"/);
  assert.match(fb[0], /record\.history_updated/);
  const cc = getTask(p.api.id)!.data.crossContract;
  assert.ok(cc.open.length && cc.open.every((x: any) => x.repo === `${p.g}-web`), "the consumer side must change");
  // a second run with the same commits: no new model call, no second request
  const second = ctxFor(p.api.id);
  const again = await crossContractCheck(second.ctx);
  assert.equal(again.status, "later");
  assert.equal(second.calls.length, 0);
  assert.equal(getTask(p.web.id)!.data.feedback.length, 1);
});

test("cross_contract_check: a teammate's ticket is asked about in Teams; 'accept' lets the work go on", async () => {
  const p = pairedTickets();
  updateTask(p.web.id, { owner: "teammate" } as any);
  const r = await crossContractCheck(ctxFor(p.api.id).ctx);
  assert.equal(r.status, "need_info", JSON.stringify(r));
  const q = (r as any).questions[0];
  assert.match(q.question, /does not match this change/);
  assert.deepEqual(q.options.slice(1), ["Change it on our side", "Accept it as it is"]);
  mergeData(p.api.id, { clarifications: [{ questions: [q.question], answer: "3", by: "you", at: new Date(Date.now() + 1000).toISOString() }] });
  const r2 = await crossContractCheck(ctxFor(p.api.id).ctx);
  assert.equal(r2.status, "ok", JSON.stringify(r2));
  assert.equal(answerChoice("2"), "ours");
  assert.equal(answerChoice("Accept it as it is"), "accept");
  assert.equal(answerChoice("wait for them"), "wait");
});

test("cross_contract_check: our side is fixed here – the implementer gets the findings, then the check passes", async () => {
  const p = pairedTickets();
  const fixed = FRONTEND_BRANCH["src/lib/records.ts"].replace("; editedBy: string; historyCount: number", "").replace("/fields/${field}`, { method: \"PATCH\", body: JSON.stringify({ value, reason }) }", "/correct`, { method: \"POST\", body: JSON.stringify({ field, value, reason }) }");
  assert.notEqual(fixed, FRONTEND_BRANCH["src/lib/records.ts"]);
  const before = git(p.fe.dir, "rev-parse", "HEAD");
  const { ctx, calls } = ctxFor(p.web.id, (name, _prompt, o) => {
    if (name === "implementer") {
      fs.writeFileSync(path.join(o.cwd, "src/lib/records.ts"), fixed);
      fs.writeFileSync(path.join(o.cwd, "src/components/FieldEditor.tsx"), "export const FieldEditor = () => null;\n");
      return { summary: "use the correct route", commitSubject: "save through the correct route", filesChanged: [], testsAdded: [], questions: [] };
    }
    return { pass: true, summary: "fits", issues: [], criteria: [] };
  });
  const r = await crossContractCheck(ctx);
  assert.equal(r.status, "ok", JSON.stringify(r));
  const fix = calls.find((c) => c.name === "implementer");
  assert.ok(fix && /New logic is not on the route the UI uses/.test(fix.prompt) && /evidence:/.test(fix.prompt), "the implementer gets the findings with evidence");
  assert.deepEqual(getTask(p.web.id)!.data.crossContract.open, []);
  assert.notEqual(git(p.fe.dir, "rev-parse", "HEAD"), before, "the fix is committed");
});

test("playbooks: cross_contract_check after the reviews / integration check, before prepublish / the PR approval", () => {
  for (const [pb, after, before] of [["dev-feature", "reviews", "prepublish"], ["dev-small-change", "reviews", "prepublish"], ["dev-lead", "integration_check", "request_approval"]] as const) {
    const names = getPlaybook(pb).steps.map((s) => s.name);
    const i = names.indexOf("cross_contract_check");
    assert.ok(i > names.indexOf(after) && i < names.indexOf(before), `${pb}: ${names.join(", ")}`);
  }
  assert.equal(typeof STEPS.cross_contract_check, "function");
});

test("integration check: the scan's blockers block without the model, routed to the side the plan names", () => {
  const be = fakeRepo("be", BACKEND_BASE, BACKEND_BRANCH);
  const fe = fakeRepo("fe", FRONTEND_BASE, FRONTEND_BRANCH);
  const st = staticAcross([{ dir: be.dir, label: "api", baseSha: be.baseSha }, { dir: fe.dir, label: "web", baseSha: fe.baseSha }], { api: { steps: ["Add editedBy to the field response"] } });
  const b = blockingIssues(st.issues);
  assert.ok(b.length >= 3, JSON.stringify(b));
  assert.equal(b.find((x) => /editedBy/.test(x.description))!.repo, "api", "the plan named it on the producer → the producer builds it");
  assert.equal(b.find((x) => /historyCount/.test(x.description))!.repo, "web", "otherwise the consumer stops reading it");
  assert.match(String(AGENTS["integration-reviewer"].system), /STATIC findings/);
});

test("plan_review rule: one route per behaviour unless the callers are moved", () => {
  const routes = [
    { method: "PATCH", path: "/records/{id}/fields/{field}", file: "app/api/records.py", line: 14, job: "edit a field", callers: ["src/lib/records.ts:12"] },
    { method: "POST", path: "/records/{id}/correct", file: "app/api/records.py", line: 19, job: "correct a field", callers: [] },
  ];
  assert.match(routeChoiceIssues({ steps: [] }, routes)[0].description, /does not say which one/);
  const issues = routeChoiceIssues({ routeChoice: { chosen: "POST /records/{id}/correct", others: ["PATCH /records/{id}/fields/{field}"], why: "history", callersMoved: [] } }, routes);
  assert.equal(issues.length, 1);
  assert.match(issues[0].description, /still called by src\/lib\/records\.ts:12/);
  assert.deepEqual(routeChoiceIssues({ routeChoice: { chosen: "POST /records/{id}/correct", others: [], why: "", callersMoved: ["src/lib/records.ts:12"] } }, routes), []);
  assert.deepEqual(routeChoiceIssues({}, routes.slice(0, 1)), [], "one route: nothing to choose");
  const planner = AGENTS.planner.schema as any;
  assert.deepEqual(Object.keys(planner.properties.routeChoice.properties), ["chosen", "others", "why", "callersMoved"]);
  assert.ok((AGENTS.explorer.schema as any).properties.routes);
});

// ------------------------------------------------------------------ F0: viewports, probes, evidence

test("viewports: one constant, the old mobile picture is the phone view, the screenshotter's widths come from it", () => {
  assert.deepEqual([VIEWPORTS.desktop.width, VIEWPORTS.tablet.width, VIEWPORTS.phone.width], [1440, 820, 390]);
  assert.equal(viewOf("mobile"), "phone");
  assert.ok(AGENTS.screenshotter.system.includes(`${VIEWPORTS.desktop.width}x${VIEWPORTS.desktop.height}`) && AGENTS.screenshotter.system.includes(`${VIEWPORTS.phone.width}x${VIEWPORTS.phone.height}`));
  assert.match(SETTLE_HELPER, /OVERFLOW/);
  assert.match(SETTLE_HELPER, /CONTROLS/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-shots-"));
  const d = path.join(dir, "a-desktop.png"), m = path.join(dir, "a-mobile.png");
  fs.writeFileSync(d, ""); fs.writeFileSync(m, "");
  assert.deepEqual(shotFiles({ taken: true, pages: [{ name: "a", route: "/", state: "", desktop: d, mobile: m }], problems: [], at: "" }).map((x) => x.view), ["desktop", "phone"]);
});

test("breakpoints from tailwind config and CSS @media; desktop stays the widest layout", () => {
  const fe = fakeRepo("bp", {
    "package.json": JSON.stringify({ name: "w", devDependencies: { tailwindcss: "3" } }),
    "tailwind.config.ts": "export default { theme: { screens: { md: '768px', xl: '1280px', '3xl': '1600px' } } };\n",
    "src/app.css": "@media (max-width: 600px) { .x { display: none; } }\n",
  });
  const bps = breakpointsOf(fe.dir);
  assert.deepEqual(bps.map((b) => `${b.name}:${b.px}`), ["600px:600", "md:768", "xl:1280", "3xl:1600"]);
  assert.equal(viewportsFor(fe.dir).views.desktop.width, 1600);
  assert.equal(viewportsFor(fe.dir, { desktop: { width: 1366 } }).views.desktop.width, 1366, "a project override wins");
});

test("probe lines: OVERFLOW and CONTROLS are parsed; controls missing below desktop are found", () => {
  const out = [
    "Running 1 test using 1 worker",
    "OVERFLOW phone td.amount",
    "OVERFLOW phone html",
    "[chromium] capture.spec.ts:3:1 x OVERFLOW tablet table.data",
    "CONTROLS desktop [\"Edit\",\"Save\",\"Search\"]",
    "CONTROLS tablet [\"Save\",\"Search\"]",
    "CONTROLS mobile [\"Search\"]",
    "CONTROLS phone [\"Search\",\"Menu\"]",
    "CONTROLS desktop [broken",
  ].join("\n");
  const p = parseProbeLines(out);
  assert.deepEqual(p.overflow, { phone: ["td.amount", "html"], tablet: ["table.data"] });
  assert.deepEqual(p.controls.phone, ["Search", "Menu"]);
  assert.deepEqual(missingControls(p), [{ view: "tablet", missing: ["Edit"] }, { view: "phone", missing: ["Edit", "Save"] }]);
});

test("evidence: met needs a passed test or live step; a cited file:line must exist", () => {
  const be = fakeRepo("ev", BACKEND_BASE);
  const dirs = { backend: be.dir };
  assert.ok(refExists("app/api/records.py:14", dirs));
  assert.ok(refExists("backend:app/api/records.py:14", dirs), "a scan ref with its label");
  assert.ok(!refExists("app/api/records.py:999", dirs), "a line past the end");
  assert.ok(!refExists("app/missing.py:1", dirs));
  assert.equal(judgeCriterion({ text: "Edits write history", status: "met", evidence: [{ kind: "read", ref: "app/services/ledger.py:9", ok: true, detail: "" }] }, dirs).status, "unverified");
  assert.equal(judgeCriterion({ text: "x", status: "met", evidence: [{ kind: "test", ref: "tests/test_records.py::test_x", ok: true, detail: "passed" }] }, dirs).status, "met");
  assert.equal(judgeCriterion({ text: "x", status: "met", evidence: [{ kind: "test", ref: "t1", ok: true, detail: "" }, { kind: "live", ref: "save", ok: false, detail: "500" }] }).status, "partial");
  assert.deepEqual(judgeCriterion({ text: "x", status: "partial", evidence: [{ kind: "read", ref: "nope.py:3", ok: true, detail: "" }] }, dirs).evidence, [], "a ref that does not exist is dropped");
  const cs = criteriaStatus({ data: { criteria: [{ text: "a", status: "met", evidence: [{ kind: "test", ref: "t", ok: true, detail: "" }] }, { text: "b", status: "unverified", evidence: [] }] } });
  assert.equal(cs.verdict, "partial");
  assert.deepEqual(cs.open.map((c) => c.text), ["b"]);
  assert.equal(staticEvidence([{ message: "m", consumerRef: "web:src/a.ts:3" }])[0].kind, "static");
});

test("broker contract(): the scanned routes and calls are returned even without an agreed contract", async () => {
  const { contract } = await import("../knowledge/broker.js");
  const p = pairedTickets();
  await crossContractCheck(ctxFor(p.api.id).ctx);
  const r = await contract({}, { itemId: p.web.id });
  assert.match(r.text, /Observed in the code \(static scan/);
  assert.match(r.text, /route PATCH \/api\/v1\/records\/\{\}\/fields\/\{\}/);
  assert.match(r.text, /call PATCH \/records\/\{\}\/fields\/\{\}/);
});
