export const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

// Workspace names are owner-chosen: no line breaks may reach a mail header.
const oneLine = (value: string) => value.replace(/[\r\n]+/g, " ").trim();

export function invitationEmail(input: {
  workspaceName: string;
  inviterEmail: string;
  acceptUrl: string;
  expiresAt: Date;
}): { subject: string; text: string; html: string } {
  const workspace = oneLine(input.workspaceName);
  const inviter = oneLine(input.inviterEmail);
  const expires = input.expiresAt.toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" });

  const text = [
    `${inviter} invited you to join the workspace "${workspace}".`,
    "",
    `Accept the invitation: ${input.acceptUrl}`,
    "",
    `This link expires on ${expires} (UTC). If you weren't expecting this invitation, you can ignore this email.`,
  ].join("\n");

  const html = `<!DOCTYPE html>
<html lang="en">
  <body style="font-family: system-ui, sans-serif; color: #18181b; line-height: 1.5;">
    <p><strong>${escapeHtml(inviter)}</strong> invited you to join the workspace <strong>${escapeHtml(workspace)}</strong>.</p>
    <p>
      <a href="${escapeHtml(input.acceptUrl)}"
         style="display: inline-block; background: #18181b; color: #ffffff; padding: 10px 16px; border-radius: 6px; text-decoration: none;">
        Accept invitation
      </a>
    </p>
    <p style="font-size: 14px; color: #52525b;">Or open this link: ${escapeHtml(input.acceptUrl)}</p>
    <p style="font-size: 14px; color: #52525b;">This link expires on ${escapeHtml(expires)} (UTC). If you weren't expecting this invitation, you can ignore this email.</p>
  </body>
</html>`;

  return { subject: `${inviter} invited you to ${workspace}`, text, html };
}

export function invitationRevokedEmail(input: {
  workspaceName: string;
  inviterEmail: string;
}): { subject: string; text: string; html: string } {
  const workspace = oneLine(input.workspaceName);
  const inviter = oneLine(input.inviterEmail);

  return {
    subject: `Your invitation to ${workspace} was revoked`,
    text: `${inviter} revoked your invitation to join the workspace "${workspace}". The link in the earlier email no longer works.`,
    html: `<!DOCTYPE html>
<html lang="en">
  <body style="font-family: system-ui, sans-serif; color: #18181b; line-height: 1.5;">
    <p><strong>${escapeHtml(inviter)}</strong> revoked your invitation to join the workspace <strong>${escapeHtml(workspace)}</strong>. The link in the earlier email no longer works.</p>
  </body>
</html>`,
  };
}
