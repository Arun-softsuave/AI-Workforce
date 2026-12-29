/**
 * AIW 3.9.5: the "chats" onboarding step (right after notifications) and `aiw chats` – which team chats the shared-brain
 * reader reads. Behavioural: runs the CLI and checks the stored project config. Generic fixtures only.
 */
import "./helpers.js";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { saveSettings, upsertProject, normaliseProject, getProject, loadProjects, removeProject, DEFAULT_SETTINGS, V39_KEYS, v39On } from "../core/config.js";
import { db } from "../core/db.js";
import { main } from "../cli/main.js";
import { teamsSource } from "../brain/shared/sources/teamsMcp.js";
import { slackSource } from "../brain/shared/sources/slack.js";
import { sourcesFor } from "../brain/shared/sources/index.js";

saveSettings({ ...structuredClone(DEFAULT_SETTINGS), notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" } });

async function run(...argv: string[]): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...x: unknown[]) => { lines.push(x.map(String).join(" ")); };
  try { const code = await main(argv); return { code, text: lines.join("\n") }; } finally { console.log = orig; }
}
const setupJson = async () => JSON.parse((await run("setup", "--json")).text);
const addProject = (id: string, brain: Record<string, unknown> = { backend: "local" }) =>
  upsertProject(normaliseProject({ id, jira: { site: "x", keys: [id.toUpperCase()] }, github: { repo: `acme/${id}`, baseBranch: "main" }, local: { path: "." }, roles: ["fullstack-developer"], brain }));

beforeEach(() => {
  delete process.env.AIW_V39_OFF;
  db().prepare("DELETE FROM setup_progress").run();
  for (const p of loadProjects()) removeProject(p.id);
});

test("3.9.5: the chats step comes right after notifications and is the next step once notifications is done", async () => {
  const s = await setupJson();
  const names = s.steps.map((x: any) => x.step);
  assert.equal(names[names.indexOf("notifications") + 1], "chats");
  for (const st of ["prereqs", "service", "model", "profile", "connectors", "notifications"]) await run("setup", "skip", st);
  addProject("pa");
  assert.equal((await setupJson()).next, "chats");
});

test("3.9.5: already-configured chats make the step done by itself (also when another project of the same space chose them)", async () => {
  addProject("pa", { backend: "server", url: "https://m.example.test", auth: "github", space: "acme__prod", teamsChats: ["19:team"], teamsMcpUrl: "https://mcp.example.test/mcp" });
  addProject("pb", { backend: "server", url: "https://m.example.test", auth: "github", space: "acme__prod" });
  const check = JSON.parse((await run("chats", "check", "--json")).text);
  assert.equal(check.configured, true);
  assert.equal(check.message, "Your team's chats are already being read into the brain");
  const chats = (await setupJson()).steps.find((x: any) => x.step === "chats");
  assert.equal(chats.status, "done");
  // a project in a different space without chats is not covered
  addProject("pc");
  assert.equal(JSON.parse((await run("chats", "check", "--json")).text).configured, false);
  assert.deepEqual(JSON.parse((await run("chats", "check", "--json")).text).missing, ["pc"]);
});

test("3.9.5: skipping the chats step works and says how to do it later", async () => {
  addProject("pa");
  const r = await run("setup", "skip", "chats");
  assert.equal(r.code, 0);
  assert.match(r.text, /\/aiw-chats/);
  assert.equal((await setupJson()).steps.find((x: any) => x.step === "chats").status, "skipped");
});

test("3.9.5: aiw chats add / remove / pause / resume change the stored choice and what the reader reads", async () => {
  addProject("pa", { backend: "local", gitShare: false });
  let r = await run("chats", "add", "pa", "--teams-chats", "19:one,19:two", "--slack-channels", "C1", "--teams-mcp-url", "https://mcp.example.test/mcp", "--no-read");
  assert.equal(r.code, 0, r.text);
  let b = getProject("pa")!.brain!;
  assert.deepEqual(b.teamsChats, ["19:one", "19:two"]);
  assert.deepEqual(b.slackChannels, ["C1"]);
  assert.equal(b.teamsMcpUrl, "https://mcp.example.test/mcp");
  assert.equal(b.gitShare, false, "other brain settings are kept");
  assert.equal((await setupJson()).steps.find((x: any) => x.step === "chats").status, "done");
  assert.deepEqual(sourcesFor("pa").map((s) => s.id).filter((x) => x === "teams" || x === "slack"), ["teams", "slack"]);
  // adding again dedupes
  await run("chats", "add", "pa", "--teams-chats", "19:two,19:three", "--no-read");
  assert.deepEqual(getProject("pa")!.brain!.teamsChats, ["19:one", "19:two", "19:three"]);

  r = await run("chats", "remove", "pa", "19:two");
  assert.equal(r.code, 0);
  assert.deepEqual(getProject("pa")!.brain!.teamsChats, ["19:one", "19:three"]);
  assert.equal((await run("chats", "remove", "pa", "19:nope")).code, 1);

  await run("chats", "pause", "pa");
  b = getProject("pa")!.brain!;
  assert.equal(b.chatsPaused, true);
  assert.deepEqual(b.teamsChats, ["19:one", "19:three"], "pause keeps the choice");
  assert.equal(teamsSource.enabled("pa"), false);
  assert.equal(slackSource.enabled("pa"), false);
  const list = JSON.parse((await run("chats", "--json")).text);
  assert.equal(list.find((x: any) => x.project === "pa").reader, "paused");

  await run("chats", "resume", "pa");
  assert.equal(getProject("pa")!.brain!.chatsPaused, undefined);
  assert.equal(teamsSource.enabled("pa"), true);
  assert.equal(JSON.parse((await run("chats", "--json")).text).find((x: any) => x.project === "pa").reader, "on");
});

test("3.9.5: with the switch off the step is skipped by itself and the command says disabled", async () => {
  assert.ok(V39_KEYS.includes("brainChatsStep"));
  process.env.AIW_V39_OFF = "brainChatsStep";
  assert.equal(v39On("brainChatsStep"), false);
  addProject("pa");
  const st = (await setupJson()).steps.find((x: any) => x.step === "chats");
  assert.equal(st.status, "skipped");
  const r = await run("chats");
  assert.match(r.text, /switched off/);
  const add = await run("chats", "add", "pa", "--teams-chats", "19:x", "--no-read");
  assert.equal(add.code, 1);
  assert.deepEqual(getProject("pa")!.brain!.teamsChats, [], "nothing stored while off");
});
