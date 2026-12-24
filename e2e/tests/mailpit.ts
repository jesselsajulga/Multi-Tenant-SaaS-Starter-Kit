import type { APIRequestContext } from "@playwright/test";

// The test API sends through Mailpit (playwright.config.ts); read it over its HTTP API.
const MAILPIT = "http://localhost:8025";

type MailpitSearch = { messages: { ID: string; Subject: string }[] };

async function emailsTo(request: APIRequestContext, to: string): Promise<MailpitSearch> {
  return (await request.get(`${MAILPIT}/api/v1/search`, { params: { query: `to:"${to}"` } })).json();
}

export async function emailSubjects(request: APIRequestContext, to: string): Promise<string[]> {
  return (await emailsTo(request, to)).messages.map((message) => message.Subject);
}

// Links to `path` in the emails sent to `to`, newest first.
export async function emailedLinks(request: APIRequestContext, to: string, path: string): Promise<string[]> {
  const search = await emailsTo(request, to);
  const links: string[] = [];
  for (const { ID } of search.messages) {
    const message = (await (await request.get(`${MAILPIT}/api/v1/message/${ID}`)).json()) as { Text: string };
    const link = new RegExp(`https?://\\S+${path}\\?token=[a-f0-9]+`).exec(message.Text)?.[0];
    if (link) links.push(link);
  }
  return links;
}
