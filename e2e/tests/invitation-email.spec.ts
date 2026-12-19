import { test, expect, type APIRequestContext } from "@playwright/test";
import { newUser, createWorkspace } from "./helpers";
import { emailedLinks } from "./mailpit";

const acceptLinks = (request: APIRequestContext, to: string) => emailedLinks(request, to, "/invitations/accept");

test("an invitation arrives by email; Resend replaces the link; the invitee accepts", async ({ browser, request }) => {
  const owner = await newUser(browser, "mail-owner");
  const workspace = `Emailed ${Date.now()}`;
  const orgId = await createWorkspace(owner.page, workspace);
  const invitee = await newUser(browser, "mail-invitee", { verified: false });

  await owner.page.goto(`/organizations/${orgId}/team`);
  await owner.page.getByRole("button", { name: "Invite Member" }).click();
  await owner.page.getByLabel("Email Address").fill(invitee.email);
  await owner.page.getByRole("button", { name: "Send Invitation" }).click();
  await expect(owner.page.getByText("Invitation sent!")).toBeVisible();

  await expect.poll(async () => (await acceptLinks(request, invitee.email)).length).toBe(1);
  const [firstLink] = await acceptLinks(request, invitee.email);

  await owner.page.getByRole("button", { name: "Resend" }).click();
  await expect(owner.page.getByText("Invitation resent.")).toBeVisible();
  await expect.poll(async () => (await acceptLinks(request, invitee.email)).length).toBe(2);
  const newest = (await acceptLinks(request, invitee.email)).find((link) => link !== firstLink)!;

  // The first link no longer works.
  await invitee.page.goto(firstLink);
  await expect(invitee.page.getByText("This invitation link is invalid or no longer available.")).toBeVisible();
  await expect(invitee.page.getByRole("button", { name: "Accept Invitation" })).toHaveCount(0);

  await invitee.page.goto(newest);
  await invitee.page.getByRole("button", { name: "Accept Invitation" }).click();
  await invitee.page.getByRole("button", { name: "Go to Dashboard" }).click();
  await expect(invitee.page).toHaveURL(/\/organizations\/[0-9a-f-]{36}\/dashboard/);
  await invitee.page.goto("/organizations");
  await expect(invitee.page.getByText(workspace).first()).toBeVisible();
});
