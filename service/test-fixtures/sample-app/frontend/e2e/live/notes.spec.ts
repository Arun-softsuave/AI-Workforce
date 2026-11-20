import { test, expect } from "@playwright/test";
import { useLiveSession } from "./session";

// Live: the real backend, signed in with the session the runner was given (sign-up → sign-in → authenticator code
// happen against the backend's API, not in the browser).
test("a signed-in user sees their notes", async ({ page, context, baseURL }) => {
  await useLiveSession(context, baseURL!);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Your notes" })).toBeVisible();
  await expect(page.locator(".note").first()).toBeVisible();
});
