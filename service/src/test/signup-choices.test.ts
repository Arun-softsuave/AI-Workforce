import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { choicesInCode, missingFields } from "../engine/qaSession.js";

/**
 * 3.2.1 (KAN-127, 2 Dec): the plugin's test-account sign-up was refused with 422 "Choose an industry / Choose a company
 * size" – the backend checks those fields against constants in its code, which its API description does not list. The
 * allowed values are now read from that code and the first one is sent.
 */
const repo = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-choices-"));
fs.mkdirSync(path.join(repo, "app", "schemas"), { recursive: true });
fs.writeFileSync(path.join(repo, "app", "schemas", "user.py"), [
  "BUYER_INDUSTRIES: tuple[str, ...] = (",
  '    "manufacturing",',
  '    "healthcare",  # comment',
  ")",
  'BUYER_COMPANY_SIZES: tuple[str, ...] = ("1-10", "11-50", "51-200")',
  'INDUSTRY_REQUIRED_MESSAGE = "Choose an industry"',
  "ROLE_NAMES = (Role.buyer, Role.owner)",
  'COUNTRIES = frozenset({"US", "IN"})',
].join("\n"));
// tests and installed packages are never read
fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
fs.writeFileSync(path.join(repo, "tests", "x.py"), 'INDUSTRIES = ("zzz",)\n');

test("a field's allowed values come from the constant in the backend's code (plural, any prefix, typed or not)", () => {
  assert.deepEqual(choicesInCode(repo, "industry"), ["manufacturing", "healthcare"]);
  assert.deepEqual(choicesInCode(repo, "company_size"), ["1-10", "11-50", "51-200"]);
  assert.deepEqual(choicesInCode(repo, "country"), ["US", "IN"]);
});

test("a constant that is not a plain list of strings, or a single message string, is not a list of choices", () => {
  assert.deepEqual(choicesInCode(repo, "role_name"), []);
  assert.deepEqual(choicesInCode(repo, "message"), []);
  assert.deepEqual(choicesInCode(repo, "nickname"), []);
});

test("the 422 from the real backend names both fields", () => {
  const json = { error: { code: "VALIDATION_ERROR", message: "body -> industry: Value error, Choose an industry; body -> company_size: Value error, Choose a company size" } };
  assert.deepEqual(missingFields(json).sort(), ["company_size", "industry"]);
});
