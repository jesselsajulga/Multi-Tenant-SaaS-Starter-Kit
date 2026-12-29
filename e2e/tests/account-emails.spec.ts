import { test, expect, type APIRequestContext } from "@playwright/test";
import { newUser, createWorkspace, signIn } from "./helpers";
import { emailedLinks, emailSubjects } from "./mailpit";
import { connectGoogle } from "./db";

const NEW_PASSWORD = "e2e-new-password-456";

async function emailedLink(request: APIRequestContext, to: string, path: string): Promise<string> {
  await expect.poll(async () => (await emailedLinks(request, to, path)).length).toBe(1);
  return (await emailedLinks(request, to, path))[0];
}

test("a new user must verify their email before creating a workspace", async ({ browser, request }) => {
  const { page, email } = await newUser(browser, "verify", { verified: false });
  const banner = page.getByText("Verify your email to create workspaces");
  await expect(banner).toBeVisible();
  await expect(page.getByRole("heading", { name: "Welcome to SaaSKit" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Create (a )?Workspace/ })).toHaveCount(0);

  const link = await emailedLink(request, email, "/verify-email");
  await page.getByRole("button", { name: "Resend email" }).click();
  await expect(page.getByText("We already sent you an email.")).toBeVisible();

  await page.goto(link);
  await page.getByRole("button", { name: "Verify email" }).click();
  await expect(page.getByText("Your email is verified.")).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();

  await createWorkspace(page, `Verified ${Date.now()}`);
  await expect(banner).toHaveCount(0);
});

test("opening a verification link signed out asks for sign-in first, then verifies", async ({ browser, request }) => {
  const { email, password } = await newUser(browser, "verify-later", { verified: false });
  const link = await emailedLink(request, email, "/verify-email");
  const page = await (await browser.newContext()).newPage();

  await page.goto(link);
  await expect(page).toHaveURL(/\/login\?returnTo=/);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Verify email" }).click();

  await expect(page.getByText("Your email is verified.")).toBeVisible();
});

test("a forgotten password is reset by email, and the old session and password stop working", async ({ browser, request }) => {
  const { page: oldSession, email, password } = await newUser(browser, "forgot");
  const page = await (await browser.newContext()).newPage();

  await page.goto("/login");
  await page.getByRole("link", { name: "Forgot password?" }).click();
  // The login page has an "Email" field too: wait for the new page before filling.
  await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Send reset link" }).click();
  await expect(page.getByText("a reset link is on its way")).toBeVisible();

  await page.goto(await emailedLink(request, email, "/reset-password"));
  await page.getByLabel("New password").fill(NEW_PASSWORD);
  await page.getByRole("button", { name: "Set new password" }).click();
  await expect(page.getByText("Your password has been updated.")).toBeVisible();

  await oldSession.goto("/organizations");
  await expect(oldSession).toHaveURL(/\/login/);
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Invalid email or password")).toBeVisible();
  await signIn(page, email, NEW_PASSWORD);
});

test("changing the password keeps this device signed in and signs out the others", async ({ browser, request }) => {
  const { page, email, password } = await newUser(browser, "change");
  const otherDevice = await (await browser.newContext()).newPage();
  await signIn(otherDevice, email, password);

  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Account settings" }).click();
  await page.getByLabel("Current password").fill(password);
  await page.getByLabel("New password").fill(NEW_PASSWORD);
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByText("Password changed.")).toBeVisible();
  await expect.poll(() => emailSubjects(request, email)).toContain("Your password was changed");

  await page.reload();
  await expect(page.getByRole("heading", { name: "Account settings" })).toBeVisible();
  await otherDevice.goto("/organizations");
  await expect(otherDevice).toHaveURL(/\/login/);
});

test("connecting Google asks for the password and explains a refusal", async ({ browser }) => {
  const { page } = await newUser(browser, "google-link");
  await page.goto("/account");
  await expect(page.getByText("Not connected.")).toBeVisible();
  await page.getByLabel("Your password").fill("not-the-password");
  await page.getByRole("button", { name: "Connect Google" }).click();
  await expect(page.getByText("Current password is incorrect")).toBeVisible();

  await page.goto("/account?error=google_email_mismatch");
  await expect(page.getByText("Choose the Google account that uses the same email as this account.")).toBeVisible();
  await page.goto("/account?error=made-up-text");
  await expect(page.getByRole("heading", { name: "Google sign-in" })).toBeVisible();
  await expect(page.getByText("made-up-text")).toHaveCount(0);
});

test("the right password sends the browser to Google", async ({ browser }) => {
  const { page, password } = await newUser(browser, "google-start");
  // Never contact Google: answer in its place.
  await page.route("https://accounts.google.com/**", (route) => route.fulfill({ body: "Google stand-in" }));
  await page.goto("/account");
  await page.getByLabel("Your password").fill(password);
  await page.getByRole("button", { name: "Connect Google" }).click();
  await expect(page).toHaveURL(/^https:\/\/accounts\.google\.com\//);
});

test("a connected account says so, without an error left by a repeated callback", async ({ browser }) => {
  const { page, email } = await newUser(browser, "google-connected");
  await connectGoogle(email);
  await page.goto("/account?error=sso_failed");
  await expect(page.getByText("Connected. You can sign in with Google.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect Google" })).toHaveCount(0);
  await expect(page.getByText("Connecting Google didn't work.")).toHaveCount(0);
});

test("an unverified user must verify their email before connecting Google", async ({ browser }) => {
  const { page } = await newUser(browser, "google-unverified", { verified: false });
  await page.goto("/account");
  await expect(page.getByText("Verify your email before connecting Google.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect Google" })).toHaveCount(0);
});
