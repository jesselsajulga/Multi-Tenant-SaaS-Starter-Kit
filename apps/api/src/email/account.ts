import { escapeHtml } from "./invitation";

export type EmailTokenPurpose = "VERIFY_EMAIL" | "RESET_PASSWORD";

const COPY = {
  VERIFY_EMAIL: {
    subject: "Verify your email address",
    intro: "Confirm that this is your email address. You'll need to be signed in to your account.",
    action: "Verify email",
    expiry: "This link expires in 24 hours. If you didn't create an account, don't open it: you can ignore this email.",
  },
  RESET_PASSWORD: {
    subject: "Reset your password",
    intro: "Someone asked to reset the password for your account.",
    action: "Choose a new password",
    expiry: "This link expires in 1 hour and works once. If it wasn't you, ignore this email: your password stays the same.",
  },
} satisfies Record<EmailTokenPurpose, object>;

export function accountEmail(purpose: EmailTokenPurpose, url: string): { subject: string; text: string; html: string } {
  const { subject, intro, action, expiry } = COPY[purpose];

  const text = [intro, "", `${action}: ${url}`, "", expiry].join("\n");

  const html = `<!DOCTYPE html>
<html lang="en">
  <body style="font-family: system-ui, sans-serif; color: #18181b; line-height: 1.5;">
    <p>${escapeHtml(intro)}</p>
    <p>
      <a href="${escapeHtml(url)}"
         style="display: inline-block; background: #18181b; color: #ffffff; padding: 10px 16px; border-radius: 6px; text-decoration: none;">
        ${escapeHtml(action)}
      </a>
    </p>
    <p style="font-size: 14px; color: #52525b;">Or open this link: ${escapeHtml(url)}</p>
    <p style="font-size: 14px; color: #52525b;">${escapeHtml(expiry)}</p>
  </body>
</html>`;

  return { subject, text, html };
}
