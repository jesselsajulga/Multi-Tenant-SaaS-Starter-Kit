import { expect, type Browser, type Page } from "@playwright/test";
import { createInvitation, markEmailVerified } from "./db";

export const PASSWORD = "e2e-password-123";

export function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
}

export async function signIn(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  // The first visits compile this page while every worker waits for it.
  await expect(page).toHaveURL(/\/organizations/, { timeout: 30_000 });
}

// A new user in its own browser context (own cookies), signed up through the UI and signed in.
// Verified unless the test is about verification: creating a workspace requires it.
export async function newUser(
  browser: Browser,
  prefix: string,
  { verified = true } = {}
): Promise<{ page: Page; email: string; password: string }> {
  const page = await (await browser.newContext()).newPage();
  const email = uniqueEmail(prefix);

  await page.goto("/signup");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign up", exact: true }).click();
  await expect(page).toHaveURL(/\/login/);
  if (verified) await markEmailVerified(email);

  await signIn(page, email, PASSWORD);
  return { page, email, password: PASSWORD };
}

const UUID = "[0-9a-f-]{36}";

export async function createWorkspace(page: Page, name: string): Promise<string> {
  await page.goto("/organizations");
  await page.getByRole("button", { name: /Create (a )?Workspace/ }).first().click();
  await page.getByLabel("Workspace Name").fill(name);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/organizations/${UUID}/dashboard`));
  return page.url().match(new RegExp(`/organizations/(${UUID})`))![1];
}

export async function createProject(page: Page, orgId: string, name: string): Promise<string> {
  await page.goto(`/organizations/${orgId}/projects`);
  // An empty projects page shows the button twice (header and empty state); both open the dialog.
  await page.getByRole("button", { name: "New Project" }).first().click();
  await page.getByLabel("Project Name").fill(name);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await page.getByRole("link", { name }).first().click();
  await expect(page).toHaveURL(new RegExp(`/projects/${UUID}`));
  return page.url().match(new RegExp(`/projects/(${UUID})`))![1];
}

// The workspace picker has finished loading, so an absence check after this means something.
export async function expectPickerLoaded(page: Page): Promise<void> {
  await expect(page).toHaveURL(/\/organizations(\?.*)?$/);
  await expect(page.getByRole("button", { name: /Create (a )?Workspace/ }).first()).toBeVisible();
}

type SignedIn = { page: Page; email: string };

// The owner invites the member, who accepts through the invitation link.
export async function inviteAndAccept(owner: SignedIn, member: SignedIn, orgId: string): Promise<void> {
  const token = await createInvitation({ organizationId: orgId, email: member.email, inviterEmail: owner.email });
  await member.page.goto(`/invitations/accept?token=${token}`);
  await member.page.getByRole("button", { name: "Accept Invitation" }).click();
  await member.page.getByRole("button", { name: "Go to Dashboard" }).click();
  await expect(member.page).toHaveURL(/\/organizations/);
}
