import { test, expect } from "@playwright/test";
import { newUser, createWorkspace, createProject, inviteAndAccept } from "./helpers";

test("a member's new folder reaches the owner's notifications, not their own", async ({ browser }) => {
  const owner = await newUser(browser, "activity-owner");
  const orgId = await createWorkspace(owner.page, `Activity ${Date.now()}`);
  const project = `Project ${Date.now()}`;
  const projectId = await createProject(owner.page, orgId, project);
  const member = await newUser(browser, "activity-member");
  await inviteAndAccept(owner, member, orgId);

  await member.page.goto(`/organizations/${orgId}/projects/${projectId}`);
  await member.page.getByRole("button", { name: "New folder" }).click();
  await member.page.getByLabel("Folder name").fill("Designs");
  await member.page.getByRole("button", { name: "Create folder" }).click();
  await expect(member.page.getByRole("link", { name: "Designs", exact: true })).toBeVisible();

  const message = `${member.email} created the folder "Designs" in ${project}.`;
  await owner.page.goto("/notifications");
  await expect(owner.page.getByText(message)).toBeVisible();
  await member.page.goto("/notifications");
  await expect(member.page.getByText("You have no notifications.")).toBeVisible();
});
