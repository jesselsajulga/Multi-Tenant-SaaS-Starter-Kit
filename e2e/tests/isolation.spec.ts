import { test, expect } from "@playwright/test";
import { newUser, createWorkspace, createProject } from "./helpers";

test("user B cannot reach user A's workspace, project or folder", async ({ browser }) => {
  const a = await newUser(browser, "iso-a");
  const workspace = `Private ${Date.now()}`;
  const project = `Secret project ${Date.now()}`;
  const folder = `Secret folder ${Date.now()}`;
  const orgId = await createWorkspace(a.page, workspace);
  await createProject(a.page, orgId, project);
  const projectUrl = a.page.url();

  await a.page.getByRole("button", { name: "New folder" }).click();
  await a.page.getByLabel("Folder name").fill(folder);
  await a.page.getByRole("button", { name: "Create folder" }).click();
  await a.page.getByRole("link", { name: folder, exact: true }).click();
  await expect(a.page).toHaveURL(/\?folder=/);
  const folderUrl = a.page.url();

  const b = await newUser(browser, "iso-b");
  for (const url of [`/organizations/${orgId}/dashboard`, projectUrl, folderUrl]) {
    await b.page.goto(url);
    // No access sends B back to the workspace picker.
    await expect(b.page).toHaveURL(/\/organizations(\?.*)?$/);
    for (const name of [workspace, project, folder]) {
      await expect(b.page.getByText(name)).toHaveCount(0);
    }
  }
});
