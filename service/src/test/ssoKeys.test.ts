import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { isSsoProfile, withSsoKeys, ssoKeys, ssoProblem, _resetSsoCache } from "../engine/ssoKeys.js";

const CONFIG = `[sso-session dev]
sso_start_url = https://example.awsapps.com/start
sso_region = us-east-1

[profile dev-sso]
sso_session = dev
sso_account_id = 111111111111
sso_role_name = Dev

[profile plain]
region = us-east-1
`;

test("an SSO profile is told apart from a plain one", () => {
  assert.equal(isSsoProfile("dev-sso", CONFIG), true);
  assert.equal(isSsoProfile("plain", CONFIG), false);
  assert.equal(isSsoProfile("missing", CONFIG), false);
});

test("SSO keys replace stored keys; without a profile nothing changes", () => {
  const read = () => ({ AWS_ACCESS_KEY_ID: "fresh", AWS_SECRET_ACCESS_KEY: "s", AWS_SESSION_TOKEN: "t" });
  const stored = { AWS_ACCESS_KEY_ID: "old", AWS_SECRET_ACCESS_KEY: "old", OTHER: "x" };
  assert.deepEqual(withSsoKeys(stored, read as any), stored, "no AWS_PROFILE → stored keys as they are");
});

test("an expired SSO sign-in leaves the keys out and says how to fix it", () => {
  _resetSsoCache();
  const run = () => { const e: any = new Error("fail"); e.stderr = "Error loading SSO Token: Token for nue-dev does not exist"; throw e; };
  assert.equal(ssoKeys("nue-dev", run as any), undefined);
  assert.match(ssoProblem()?.reason ?? "", /aws sso login --profile nue-dev/);
});

test("fresh SSO keys are read from the CLI answer", () => {
  _resetSsoCache();
  const run = () => JSON.stringify({ Version: 1, AccessKeyId: "AK", SecretAccessKey: "SK", SessionToken: "ST", Expiration: new Date(Date.now() + 3_600_000).toISOString() });
  const k = ssoKeys("nue-dev", run as any)!;
  assert.equal(k.AWS_ACCESS_KEY_ID, "AK");
  assert.equal(k.AWS_SESSION_TOKEN, "ST");
  assert.equal(ssoProblem(), undefined);
});
