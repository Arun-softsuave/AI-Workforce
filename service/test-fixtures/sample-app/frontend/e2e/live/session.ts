import type { BrowserContext } from "@playwright/test";

/**
 * Signed in without the login screen (it needs an authenticator code): the session the test runner was given, as the
 * cookies this app uses – AIW_SESSION_COOKIES (a JSON list of {name, value}) or the access token in E2E_ACCESS_TOKEN.
 */
export async function useLiveSession(context: BrowserContext, baseURL: string): Promise<void> {
  const list: { name: string; value: string }[] = process.env.AIW_SESSION_COOKIES
    ? JSON.parse(process.env.AIW_SESSION_COOKIES)
    : process.env.E2E_ACCESS_TOKEN ? [{ name: "sample_notes_access", value: process.env.E2E_ACCESS_TOKEN }] : [];
  if (!list.length) throw new Error("no live session: set E2E_ACCESS_TOKEN or AIW_SESSION_COOKIES");
  await context.addCookies(list.map((c) => ({ ...c, url: baseURL })));
}
