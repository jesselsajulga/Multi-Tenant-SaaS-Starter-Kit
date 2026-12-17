import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { newUser, createWorkspace, createProject } from "./helpers";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "hello.txt");

// A signed-in owner on a fresh project's files page.
async function openNewProject(browser: Parameters<typeof newUser>[0], prefix: string): Promise<Page> {
  const { page } = await newUser(browser, prefix);
  const orgId = await createWorkspace(page, `Files ${Date.now()}`);
  await createProject(page, orgId, `Project ${Date.now()}`);
  return page;
}

async function newFolder(page: Page, name: string) {
  await page.getByRole("button", { name: "New folder" }).click();
  await page.getByLabel("Folder name").fill(name);
  await page.getByRole("button", { name: "Create folder" }).click();
  await expect(page.getByRole("link", { name, exact: true })).toBeVisible();
}

async function rowAction(page: Page, name: string, action: string) {
  await page.getByRole("button", { name: `Actions for ${name}`, exact: true }).click();
  await page.getByRole("menuitem", { name: action }).click();
}

// `inner` stays inside `outer` horizontally (a long unbroken name stretches its own box instead).
async function expectWithin(inner: Locator, outer: Locator) {
  const a = (await inner.boundingBox())!;
  const b = (await outer.boundingBox())!;
  expect(a.x + a.width).toBeLessThanOrEqual(b.x + b.width + 1);
}

async function expectInsideViewport(page: Page, locator: Locator) {
  const box = (await locator.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
}

test("folders: create, rename, move, delete", async ({ browser }) => {
  const page = await openNewProject(browser, "folders");
  const projectRoot = page.url();

  await newFolder(page, "Alpha");
  await newFolder(page, "Beta");

  await rowAction(page, "Alpha", "Rename");
  await page.getByLabel("Folder name").fill("Alpha renamed");
  await page.getByRole("button", { name: "Rename folder" }).click();
  await expect(page.getByRole("link", { name: "Alpha renamed", exact: true })).toBeVisible();

  await rowAction(page, "Beta", "Move");
  await page.getByRole("combobox").click();
  await page.getByRole("option", { name: "Alpha renamed" }).click();
  await page.getByRole("button", { name: "Move folder" }).click();
  await expect(page.getByRole("link", { name: "Beta", exact: true })).toBeHidden();

  await page.getByRole("link", { name: "Alpha renamed", exact: true }).click();
  await expect(page.getByRole("link", { name: "Beta", exact: true })).toBeVisible();

  await page.goto(projectRoot);
  await rowAction(page, "Alpha renamed", "Delete");
  await page.getByRole("button", { name: "Delete folder" }).click();
  await expect(page.getByText("This folder is empty")).toBeVisible();
});

test("files: upload, download, delete", async ({ browser }) => {
  const page = await openNewProject(browser, "files");

  await page.locator('input[type="file"]').setInputFiles(fixture);
  await expect(page.getByRole("region", { name: "Uploads" }).getByText("Uploaded")).toBeVisible();
  await expect(page.getByRole("button", { name: "Actions for hello.txt" })).toBeVisible();

  const downloading = page.waitForEvent("download");
  await rowAction(page, "hello.txt", "Download");
  const download = await downloading;
  expect(await readFile(await download.path(), "utf8")).toBe("hello e2e");

  await rowAction(page, "hello.txt", "Delete");
  await page.getByRole("button", { name: "Delete file" }).click();
  await expect(page.getByText("This folder is empty")).toBeVisible();
});

test("long names wrap in Move and Delete dialogs", async ({ browser }) => {
  const page = await openNewProject(browser, "long-names");
  const longName = "a".repeat(100); // the folder name limit
  await newFolder(page, longName);

  await rowAction(page, longName, "Move");
  const move = page.getByRole("dialog");
  await expectInsideViewport(page, move);
  await expectWithin(move.getByRole("heading"), move);
  await page.getByRole("combobox").click();
  const list = page.getByRole("listbox");
  await expectInsideViewport(page, list);
  await expectWithin(list.getByRole("option", { name: longName }).locator("span").last(), list);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  await rowAction(page, longName, "Delete");
  const remove = page.getByRole("dialog");
  await expectInsideViewport(page, remove);
  await expectWithin(remove.getByRole("heading"), remove);
});
