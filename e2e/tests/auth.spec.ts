import { test, expect } from "@playwright/test";
import { newUser, signIn, PASSWORD } from "./helpers";

test("sign up, sign out, sign in", async ({ browser }) => {
  const { page, email } = await newUser(browser, "auth");
  await expect(page).toHaveURL(/\/organizations$/);

  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login/);

  await signIn(page, email, PASSWORD);
  await expect(page).toHaveURL(/\/organizations$/);
});

test("wrong password shows an error", async ({ browser }) => {
  const { page, email } = await newUser(browser, "wrong-pass");
  await page.context().clearCookies();

  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill("not-the-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  await expect(page.getByText("Invalid email or password")).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
});

test("login page explains a failed Google sign-in, and ignores unknown codes", async ({ page }) => {
  await page.goto("/login?error=sso_failed");
  await expect(page.getByText("Google sign-in didn't work. Please try again.")).toBeVisible();

  await page.goto("/login?error=made-up-text");
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(page.getByText("made-up-text")).toHaveCount(0);
  await expect(page.getByText("Google sign-in")).toHaveCount(0);
});
