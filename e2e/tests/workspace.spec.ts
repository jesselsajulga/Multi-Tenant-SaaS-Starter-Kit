import { test, expect } from "@playwright/test";
import { newUser, createWorkspace } from "./helpers";

test("create a workspace and land on it", async ({ browser }) => {
  const { page } = await newUser(browser, "workspace");
  const name = `Workspace ${Date.now()}`;

  const orgId = await createWorkspace(page, name);

  expect(orgId).toMatch(/^[0-9a-f-]{36}$/);
  await expect(page.getByText(name).first()).toBeVisible();
});
