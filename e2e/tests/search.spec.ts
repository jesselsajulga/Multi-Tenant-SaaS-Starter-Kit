import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect, type Page } from "@playwright/test";
import { apiEnv } from "../playwright.config";
import { E2E_BUCKET, verifyTestTarget } from "../scripts/guard.mjs";
import { approveForAi } from "./db";
import { createProject, createWorkspace, newUser } from "./helpers";

const apiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "apps", "api");
let worker: ChildProcess;

// The document worker is a program of its own; only these tests need it.
test.beforeAll(async () => {
  const refusal = await verifyTestTarget(apiEnv.DATABASE_URL, E2E_BUCKET, [
    apiEnv.TENANT_DATABASE_URL,
    apiEnv.SYSTEM_DATABASE_URL,
  ]);
  if (refusal) throw new Error(refusal);

  worker = spawn(process.execPath, ["--import", "tsx", "src/document-worker.ts"], {
    cwd: apiDir,
    env: apiEnv,
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    let output = "";
    worker.stdout!.on("data", (data) => {
      output += data;
      if (output.includes("Document worker started")) resolve();
    });
    worker.once("exit", () => reject(new Error(`The document worker stopped: ${output}`)));
  });
});

test.afterAll(() => {
  worker?.kill();
});

async function openProject(page: Page) {
  const orgId = await createWorkspace(page, `Search ${Date.now()}`);
  await approveForAi(orgId);
  await createProject(page, orgId, "Support");
  return orgId;
}

async function upload(page: Page, name: string, text: string) {
  await page.locator('input[type="file"]').setInputFiles({ name, mimeType: "", buffer: Buffer.from(text) });
  const row = page.getByRole("row", { name: new RegExp(name) });
  await expect(row).toBeVisible();
  // The worker looks for new files every 5 seconds; the page shows the status it had when it loaded.
  await expect(async () => {
    await page.reload();
    await expect(row.getByText("Searchable", { exact: true })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 40_000 });
}

async function search(page: Page, orgId: string, query: string) {
  await page.goto(`/organizations/${orgId}/dashboard`);
  await page.getByRole("link", { name: "Search", exact: true }).click();
  await page.getByLabel("Question or keywords").fill(query);
  await page.getByRole("button", { name: "Search", exact: true }).click();
}

test("an uploaded document becomes searchable and its passage is found", async ({ browser }) => {
  const { page } = await newUser(browser, "search");
  const orgId = await openProject(page);
  await upload(page, "policy.md", "# Office\n\nWe open at nine.\n\n# Refunds\n\nRefunds are issued within 14 days.\n");

  await search(page, orgId, "how long do refunds take");
  const first = page.getByRole("main").getByRole("listitem").first();
  await expect(first).toContainText("Refunds are issued within 14 days.");
  await expect(first.getByRole("heading", { name: "policy.md" })).toBeVisible();
  await expect(first.getByRole("link", { name: "Support" })).toBeVisible();
  // The question must not end up in the browser history or server logs.
  expect(page.url()).toMatch(/\/search$/);

  const download = page.waitForEvent("download");
  await first.getByRole("button", { name: "Download policy.md" }).click();
  expect((await download).suggestedFilename()).toBe("policy.md");

  // Nothing is wider than a small phone's screen.
  await page.setViewportSize({ width: 320, height: 640 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test("HTML in a document is shown as text", async ({ browser }) => {
  const { page } = await newUser(browser, "search-html");
  const orgId = await openProject(page);
  const html = "<img src=x onerror=alert(1)>";
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    return dialog.dismiss();
  });
  await upload(page, "html.txt", `Pineapple ${html}`);

  await search(page, orgId, "pineapple");
  const main = page.getByRole("main");
  await expect(main.getByText(html)).toBeVisible();
  await expect(main.locator("li img")).toHaveCount(0);
  expect(dialogs).toBe(0);
});

test("a workspace without approval has no search", async ({ browser }) => {
  const { page } = await newUser(browser, "search-off");
  const orgId = await createWorkspace(page, `No AI ${Date.now()}`);
  await expect(page.getByRole("link", { name: "Projects", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Search", exact: true })).toHaveCount(0);

  await page.goto(`/organizations/${orgId}/search`);
  await expect(page.getByText("Document search is not enabled for this workspace.")).toBeVisible();
  await expect(page.getByLabel("Question or keywords")).toHaveCount(0);
});
