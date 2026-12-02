/**
 * 3.3 (C1): what a ticket's screenshots need, decided from the change itself (no AI) – agreed with the owner on 2 Dec:
 * "if the ticket doesn't depend on MFA or the password, skip those steps; ask for credentials in Teams only when needed".
 *
 *  - loginNeeded: the change is ABOUT signing in (login, MFA, sessions, tokens, passwords, sign-up, the identity service) –
 *    then the real sign-in is the feature under test and must be used. Otherwise a local session (engine/localSession.ts)
 *    is enough: no cloud keys, no MFA, no question to anyone.
 *  - cloudNeeded: the changed code calls a cloud service itself (file storage, email, AI models…) – then the backend needs
 *    working cloud keys for those screens whatever the sign-in.
 *  - mobileNeeded: the change touches the responsive layout, or the ticket asks for mobile – otherwise desktop pictures only.
 *  - uiChanged: a frontend file that renders something changed – a backend-only or tests-only change has no pictures.
 */
export interface ScreenshotNeeds { loginNeeded: boolean; cloudNeeded: boolean; mobileNeeded: boolean; uiChanged: boolean; why: string[] }

const AUTH_WORDS = /\b(log ?in|log ?out|sign[ -]?in|sign[ -]?out|sign[ -]?up|register(ation)?|mfa|2fa|totp|otp|one[- ]time code|authenticator|password|passcode|session|refresh token|access token|jwt|oauth|sso|cognito|auth0|firebase auth|identity provider)\b/i;
// the FILE NAME, not its folder: src/features/auth/buyer-roles.ts (KAN-127) describes roles – it is not sign-in code
const AUTH_FILE = /^(auth|authenticat\w*|login|logout|sign-?in|sign-?up|register|mfa|totp|otp|sessions?|tokens?|passwords?|cognito|oauth\w*|sso|identity|credentials?)([._-]|$)|[._-](auth|login|logout|signin|signup|mfa|totp|otp|session|token|password|cognito|oauth|sso)([._-]|$)/i;
const baseName = (f: string) => f.replace(/\\/g, "/").split("/").pop() ?? f;
const TEST_PATH = /(^|\/)(tests?|__tests__|e2e|spec|cypress|playwright)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$/i;
const UI_FILE = /\.(tsx|jsx|vue|svelte|astro|html|css|scss|sass|less)$/i;
const CLOUD_CALL = /\bboto3\.(client|resource)\(\s*["'](s3|ses|sesv2|sns|sqs|bedrock|bedrock-runtime|textract|rekognition|comprehend|translate|polly|transcribe|lambda|dynamodb)["']|@aws-sdk\/client-(s3|ses|sesv2|sns|sqs|bedrock|bedrock-runtime|textract|rekognition|lambda|dynamodb)|\b(BlobServiceClient|QueueClient|EmailClient)\b|@azure\/(storage|communication|openai)|google\.cloud\.(storage|pubsub|aiplatform)|@google-cloud\/(storage|pubsub|aiplatform)|\bgenerate_presigned_url\b|\bput_object\b|\bsend_email\b|\binvoke_model\b/;
// layout code made for small screens – not utility classes like Tailwind's sm:/md:, which nearly every new component has
// (KAN-127 would have doubled its pictures for nothing); mobile pictures stay few, as the owner asked
const RESPONSIVE = /@media\b|useMediaQuery|useBreakpoint|\bisMobile\b|matchMedia|<Hidden\b|display:\s*\{\s*(xs|sm|md)\s*:|\b(mobile|phone)[A-Z]\w*\s*[=(:]/;
const MOBILE_WORDS = /\b(mobile|phone|responsive|small screens?|tablet|narrow)\b/i;

/** Only the added lines of a unified diff (what the change brings, not the context around it). */
export function addedLines(diff: string): string {
  return String(diff ?? "").split(/\r?\n/).filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1)).join("\n");
}

export function screenshotNeeds(input: {
  /** the frontend's changed files */ changedFiles: string[];
  /** the frontend's diff */ diff?: string;
  /** the other repositories' diffs (the backend of the same ticket) */ otherDiffs?: string[];
  /** the other repositories' changed files */ otherFiles?: string[];
  /** acceptance criteria and the ticket's title / summary */ criteria?: string[];
  /** the project's choice: auto (default), real (always the real sign-in) or local-session (never) */ login?: "auto" | "real" | "local-session";
}): ScreenshotNeeds {
  const why: string[] = [];
  const files = input.changedFiles ?? [];
  const nonTest = files.filter((f) => !TEST_PATH.test(f));
  const otherNonTest = (input.otherFiles ?? []).filter((f) => !TEST_PATH.test(f));
  const crit = (input.criteria ?? []).join("\n");
  const added = addedLines(input.diff ?? "");
  const otherAdded = (input.otherDiffs ?? []).map(addedLines).join("\n");

  const uiChanged = nonTest.some((f) => UI_FILE.test(f));
  if (!uiChanged) why.push("no frontend file that renders something changed");

  let loginNeeded = false;
  const authFile = [...nonTest, ...otherNonTest].find((f) => AUTH_FILE.test(baseName(f)));
  if (authFile) { loginNeeded = true; why.push(`the change touches sign-in code (${authFile})`); }
  else if (AUTH_WORDS.test(crit)) { loginNeeded = true; why.push(`the acceptance criteria are about signing in ("${AUTH_WORDS.exec(crit)?.[0]}")`); }
  if (input.login === "real") { loginNeeded = true; why.push("the project always uses the real sign-in (screenshots.login: real)"); }
  if (input.login === "local-session") { loginNeeded = false; why.push("the project never uses the real sign-in for screenshots (screenshots.login: local-session)"); }

  const cloudHit = CLOUD_CALL.exec(`${added}\n${otherAdded}`);
  const cloudNeeded = !!cloudHit;
  if (cloudNeeded) why.push(`the change calls a cloud service (${cloudHit![0]})`);

  const mobileNeeded = RESPONSIVE.test(added) || MOBILE_WORDS.test(crit);
  if (mobileNeeded) why.push(RESPONSIVE.test(added) ? "the change touches the responsive layout" : "the ticket mentions mobile");

  return { loginNeeded, cloudNeeded, mobileNeeded, uiChanged, why };
}
