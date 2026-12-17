import { test, expect, type APIRequestContext } from "@playwright/test";
import { newUser, createWorkspace } from "./helpers";

// The test API sends through Mailpit (playwright.config.ts); read it over its HTTP API.
const MAILPIT = "http://localhost:8025";

type MailpitSearch = { messages: { ID: string }[] };

// Accept links in the emails sent to `to`, newest first.
async function acceptLinks(request: APIRequestContext, to: string): Promise<string[]> {
  const search = (await (
    await request.get(`${MAILPIT}/api/v1/search`, { params: { query: `to:"${to}"` } })
  ).json()) as MailpitSearch;
  const links: string[] = [];
  for (const { ID } of search.messages) {
    const message = (await (await request.get(`${MAILPIT}/api/v1/message/${ID}`)).json()) as { Text: string };
    const link = /https?:\/\/\S+\/invitations\/accept\?token=[a-f0-9]+/.exec(message.Text)?.[0];
    if (link) links.push(link);
  }
  return links;
}

test("an invitation arrives by email; Resend replaces the link; the invitee accepts", async ({ browser, request }) => {
  const owner = await newUser(browser, "mail-owner");
  const workspace = `Emailed ${Date.now()}`;
  const orgId = await createWorkspace(owner.page, workspace);
  const invitee = await newUser(browser, "mail-invitee");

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
