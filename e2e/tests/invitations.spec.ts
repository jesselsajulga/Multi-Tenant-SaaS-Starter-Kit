import { test, expect } from "@playwright/test";
import { newUser, createWorkspace } from "./helpers";
import { createInvitation } from "./db";

test("owner invites, invitee accepts through the link", async ({ browser }) => {
  const owner = await newUser(browser, "inv-owner");
  const workspace = `Invited ${Date.now()}`;
  const orgId = await createWorkspace(owner.page, workspace);
  const invitee = await newUser(browser, "inv-member");

  const token = await createInvitation({ organizationId: orgId, email: invitee.email, inviterEmail: owner.email });
  await invitee.page.goto(`/invitations/accept?token=${token}`);
  await invitee.page.getByRole("button", { name: "Accept Invitation" }).click();
  await invitee.page.getByRole("button", { name: "Go to Dashboard" }).click();

  await expect(invitee.page).toHaveURL(/\/organizations/);
  await invitee.page.goto("/organizations");
  await expect(invitee.page.getByText(workspace).first()).toBeVisible();
});

test("a different account cannot use the link", async ({ browser }) => {
  const owner = await newUser(browser, "inv-owner2");
  const workspace = `Not yours ${Date.now()}`;
  const orgId = await createWorkspace(owner.page, workspace);
  const invitee = await newUser(browser, "inv-target");
  const intruder = await newUser(browser, "inv-intruder");

  const token = await createInvitation({ organizationId: orgId, email: invitee.email, inviterEmail: owner.email });
  await intruder.page.goto(`/invitations/accept?token=${token}`);
  await intruder.page.getByRole("button", { name: "Accept Invitation" }).click();

  await expect(intruder.page.getByText("Invitation email does not match authenticated user")).toBeVisible();
  await intruder.page.goto("/organizations");
  await expect(intruder.page.getByText(workspace)).toBeHidden();
});
