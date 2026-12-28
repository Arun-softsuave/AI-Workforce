import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

/** Must be imported FIRST by every test file: isolates all state in a temp AIW_HOME. */
const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-test-"));
process.env.AIW_HOME = home;
process.env.AIW_SECRETS = "memory";
process.env.AIW_DISABLE_DESKTOP = "1";
process.env.AIW_BROWSER ??= "no-browser-in-tests";        // the ticket report is saved as HTML, no PDF printing
process.env.AIW_DISABLE_FILE_SHARE = "1";
process.env.AIW_NO_TOOL_INSTALL = "1";                     // tests never download tools (uv)
process.env.AIW_NO_DOCKER = "1";                           // tests never start Docker
process.env.AIW_NO_CLOUD_CHECK = "1";                      // tests never call a cloud's identity check (a fetch is injected where tested)
process.env.AIW_NO_WEB_FETCH = "1";                       // tests never read public web pages (core/safeFetch.ts; a fetch is injected where tested)
process.env.AIW_INSTALL_DEFAULTS = "0";                    // tests start from DEFAULT_SETTINGS (the fresh-install test turns it on)
process.env.AIW_NO_GH_CLI = "1";                          // 3.9.2: the brain never borrows this computer's real `gh` login in tests
process.env.AIW_PLUGIN_DEFAULTS = "0";                   // 3.9.2: never the shipped defaults.json (no real team server URL in tests)
process.env.AIW_SHARE_OFF ??= "1";                        // 3.9.3/3.9.4: no background shared-brain writes in tests – the brain tests turn it on where they check it
process.env.AIW_OPERATOR = "0";                             // 3.0: the Teams Operator is on by default – never a real Claude process in tests (tests that need it set their own turn)
process.env.AIW_ASK_DESK = "code";                         // 2.2: the Ask desk answers from code in tests – never a real Claude process
process.env.AIW_UNDERSTAND = "code";                       // 3.9: Teams messages are read by the code reading in tests – never a real Claude call (tests inject one)
process.env.AIW_NO_MECHANIC = "1";                        // 3.8: the Project Mechanic never starts a real Claude session in tests
process.env.AIW_FAST_RETRY = "1";                          // sign-in retries wait milliseconds, not minutes
process.env.AIW_FREE_MEM_GB ??= "64";                      // the scheduler's memory hold does not depend on this computer (B6)
process.env.AIW_PLAYBOOKS = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "..", "playbooks");

export const testHome = home;

// The flow tests drive a ticket from Jira to a PR on their own, as before 19 Nov: tickets start by themselves (size L asks).
// The default – every ticket waits for your Start – has its own tests (start-gate.test.ts), which switch it back on.
{
  const { DEFAULT_SETTINGS } = await import("../core/config.js");
  DEFAULT_SETTINGS.workflow.startTickets = "large";
  // 1.3 F2: the mock agents prove nothing, so the flow tests list open criteria / gaps in the PR instead of asking
  // (accept_gaps); nov22-f2.test.ts switches the default "ask" back on
  DEFAULT_SETTINGS.workflow.evidenceGate = "list";
}

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A real git repo with a bare "origin" so fetch/rebase/push are exercised for real. */
export function makeRepo(name = "payment-service"): { repo: string; origin: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-repo-"));
  const origin = path.join(base, `${name}.git`);
  const repo = path.join(base, name);
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "--bare", "-q", "-b", "main", origin]);
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "config", "user.email", "dev@example.com");
  sh(repo, "config", "user.name", "Dev");
  fs.mkdirSync(path.join(repo, "src", "services"), { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# Payment service\n\nHandles payments and refunds through Stripe.\n");
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name, scripts: { test: "node -e \"process.exit(0)\"" }, dependencies: { express: "^4", stripe: "^14" } }, null, 2));
  fs.writeFileSync(path.join(repo, "src", "services", "refund.ts"), "import { stripe } from './stripe';\nexport async function refund(paymentId: string) {\n  return stripe.refunds.create({ payment_intent: paymentId });\n}\n");
  fs.writeFileSync(path.join(repo, "src", "services", "stripe.ts"), "export const stripe: any = {};\n");
  fs.writeFileSync(path.join(repo, "src", "app.ts"), "import { refund } from './services/refund';\nconst app: any = {};\napp.post('/payments/:id/refund', (req: any) => refund(req.params.id));\n");
  sh(repo, "add", "-A");
  sh(repo, "commit", "-q", "-m", "initial");
  sh(repo, "remote", "add", "origin", origin);
  sh(repo, "push", "-q", "origin", "main");
  return { repo, origin };
}

export async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 20_000, everyMs = 50): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, everyMs));
  }
}
