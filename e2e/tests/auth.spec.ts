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
