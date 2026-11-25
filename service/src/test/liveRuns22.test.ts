/**
 * 2.2 Phase D – safe live runs: the project's login mode is honoured before anything starts, and a port taken by
 * another app is recognised in any common runtime's wording (the backend then retries on a new free port).
 */
import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { credentialsReady, PORT_BUSY } from "../engine/localStack.js";

const fe = (auth?: "real" | "stub" | "skip") => ({ id: "web", local: { path: "." }, screenshots: auth ? { auth } : undefined } as any);

test("login mode skip: no live run, and the reason says how to turn it on", async () => {
  const r = await credentialsReady(fe("skip"), undefined, "KAN-1", false);
  assert.match(r!.reason, /switched off for web \(aiw project set web --screens-auth real/);
});

test("login mode stub: the fake-answers path (pictures labelled test data)", async () => {
  const r = await credentialsReady(fe("stub"), undefined, "KAN-1", false);
  assert.equal(r!.noBackend, true);
  assert.match(r!.reason, /stubbed sign-in \(test data\)/);
});

test("login mode real with no backend and no SSO profile: ready (nothing assumed)", async () => {
  assert.equal(await credentialsReady(fe(), undefined, "KAN-1", false), undefined);
});

test("a taken port is recognised in Node, Python (Linux / Windows), Go and generic wording", () => {
  for (const s of [
    "Error: listen EADDRINUSE: address already in use 127.0.0.1:5173",
    "OSError: [Errno 98] Address already in use",
    "[Errno 10048] Only one usage of each socket address (protocol/network address/port) is normally permitted",
    "listen tcp :8080: bind: address already in use",
    "Port 3000 is already in use",
  ]) assert.match(s, PORT_BUSY, s);
  assert.doesNotMatch("Uvicorn running on http://127.0.0.1:8000", PORT_BUSY);
});
