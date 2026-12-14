import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { roleStorageFiles, SESSION_WRITER_SYSTEM } from "../engine/localSession.js";

// 3.5.2 (12–14 Dec, CLAUDE-LEAD-BUGS L37): screenshots of admin pages were taken as a buyer – on the plugin's temporary
// database the kept account failed and the app's public sign-up made a buyer, whom the admin console shows "not found".
// Generic fixtures only – no project names.

test("3.5.2 (L37): the files that change how roles are stored are recognised; tests and screens are not", () => {
  const files = [
    "app/components/user/models/staff_role.py",
    "app/core/authz/staff_roles.py",
    "alembic/versions/20261210_add_staff_roles.py",
    "src/db/migrations/0042_permissions.ts",
    "tests/admin/test_staff_roles_api.py",
    "app/components/admin/api/v1/staff_roles.py",
    "src/features/staff/components/staff-roles-table.tsx",
    "app/models/order.py",
  ];
  assert.deepEqual(roleStorageFiles(files), [
    "app/components/user/models/staff_role.py",
    "app/core/authz/staff_roles.py",
    "alembic/versions/20261210_add_staff_roles.py",
    "src/db/migrations/0042_permissions.ts",
  ]);
  assert.deepEqual(roleStorageFiles(["README.md", "app/models/order.py"]), []);
});

test("3.5.2 (L37): the session writer is told a role's session must hold every layer its pages check", () => {
  assert.match(SESSION_WRITER_SYSTEM, /roles in layers/);
  assert.match(SESSION_WRITER_SYSTEM, /EVERY layer/);
});

test("3.5.2 (L37): on a temporary database the backend's own sessions are tried before anyone is signed up", () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "engine", "localStack.js"), "utf8");
  const fallback = src.indexOf("local sessions (the kept account failed on a temporary database)");
  const signUp = src.indexOf("createDemoAccount(frontend, backend, api");
  assert.ok(fallback > 0 && signUp > 0 && fallback < signUp, "local sessions come before the public sign-up");
});
