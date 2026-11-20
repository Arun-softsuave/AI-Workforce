import { test } from "node:test";
import assert from "node:assert/strict";
import { chat, sent, connectBot, OWNER, item } from "./teamsHarness.js";
import { recordSent } from "../../intake/teamsMessage.js";
import { transition } from "../../engine/tasks.js";
import { pollTeamsCommands } from "../../intake/teamsCommands.js";
import { setMeta } from "../../core/db.js";
import { getSecret } from "../../core/secrets.js";
import { upsertProject, normaliseProject } from "../../core/config.js";
import { repo } from "./teamsHarness.js";

// 19 Nov: the owner answered "please send fresh AWS keys" by QUOTING that message; the quote routing answered
// "KAN-54@nue-frontend was already answered. Change it?" and the keys never reached the vault.
test("AWS keys sent as a quoted reply to the request are saved and used", async () => {
  await connectBot();
  upsertProject(normaliseProject({ id: "shop-web", group: "shop-g", jira: { site: "acme.atlassian.net", keys: ["SHOP"] }, github: { repo: "acme/web", baseBranch: "main" }, local: { path: repo }, roles: ["frontend-developer"], autonomy: "plan" }));
  setMeta("qa.token.asked", "shop-web");
  // the request, as sent: linked to the waiting part and a question key – the part is PAUSED, so that "question" is not open
  const part = item("SHOP-1", "RUNNING");
  transition(part.id, "PAUSED", "waiting for a test login");
  const askId = "ask-keys-1";
  recordSent({ msgId: askId, clientMsgId: null, itemId: "SHOP-1", questionKey: "q:qa-login:shop-web:1", text: "🔑 SHOP-1: please send fresh AWS keys for the PR screenshots" } as any);
  const before = sent.length;
  let t = Date.now() + 60_000;
  chat.push({ id: `m-keys`, conversationId: OWNER, from: "Owner", fromId: OWNER, isMine: false, time: new Date(t).toISOString(),
    text: "SET AWS_ACCESS_KEY_ID=ASIAEXAMPLEEXAMPLE99\nSET AWS_SECRET_ACCESS_KEY=abcdEFGHijklMNOPqrstUVWXyz0123456789abcd\nSET AWS_SESSION_TOKEN=IQoJEXAMPLEexampleEXAMPLEexampleEXAMPLEexample0",
    replyTo: { messageId: askId } } as any);
  await pollTeamsCommands(true);
  const reply = sent.slice(before).join("\n");
  assert.match(reply, /Saved for testing/, reply);
  assert.doesNotMatch(reply, /already answered/);
  const env = JSON.parse(getSecret("qa.shop-web.env") ?? "{}");
  assert.deepEqual(Object.keys(env).sort(), ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]);
  assert.ok(!reply.includes("ASIAEXAMPLE"), "the reply never repeats a value");
  t++;
});
