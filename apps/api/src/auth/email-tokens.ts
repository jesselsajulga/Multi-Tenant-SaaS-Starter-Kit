import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";

import { prisma } from "../db";
import type { Prisma } from "../generated/prisma/client";
import { accountEmail, type EmailTokenPurpose } from "../email/account";
import { sendEmail } from "../email/transport";
import { safeErrorSummary } from "../storage/safe-error";

const HOUR_MS = 60 * 60 * 1000;
// The web app's reset page states this wait.
const RESEND_WAIT_MS = 5 * 60 * 1000;

const LINKS = {
  VERIFY_EMAIL: { path: "/verify-email", ttlMs: 24 * HOUR_MS },
  RESET_PASSWORD: { path: "/reset-password", ttlMs: HOUR_MS },
} satisfies Record<EmailTokenPurpose, object>;

const frontendUrl = () => process.env.FRONTEND_URL || "http://localhost:3000";

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

// Emails a new one-time link, replacing any earlier one of the same purpose. If one was sent in the
// last 5 minutes it sends nothing ("waiting") and that link keeps working. Never throws, so callers
// may leave it running. Logs never carry the link (it grants access) or the address.
export async function sendAccountEmail(
  app: FastifyInstance,
  user: { id: string; email: string },
  purpose: EmailTokenPurpose,
): Promise<"sent" | "failed" | "waiting"> {
  const { path, ttlMs } = LINKS[purpose];
  const token = randomBytes(32).toString("hex");
  const tokenHash = hashToken(token);
  try {
    const now = Date.now();
    const data = { tokenHash, expiresAt: new Date(now + ttlMs), createdAt: new Date(now) };
    // Each write is conditional in the database, so of several requests at once only one sends.
    const replaced = await prisma.emailToken.updateMany({
      where: { userId: user.id, purpose, createdAt: { lt: new Date(now - RESEND_WAIT_MS) } },
      data,
    });
    if (replaced.count === 0) {
      const created = await prisma.emailToken.createMany({
        data: [{ userId: user.id, purpose, ...data }],
        skipDuplicates: true,
      });
      if (created.count === 0) return "waiting";
    }

    await sendEmail({ to: user.email, ...accountEmail(purpose, `${frontendUrl()}${path}?token=${token}`) });
    return "sent";
  } catch (err) {
    // Nobody got this link: end the wait so the user can retry at once.
    await prisma.emailToken
      .updateMany({ where: { tokenHash }, data: { createdAt: new Date(0) } })
      .catch(() => {});
    app.log.error({ err: safeErrorSummary(err) }, "Account email failed");
    return "failed";
  }
}

// Tells the owner, in case it wasn't them. No cooldown: every change must be reported. Never throws.
export async function sendPasswordChangedEmail(app: FastifyInstance, to: string): Promise<void> {
  try {
    await sendEmail({ to, ...accountEmail("PASSWORD_CHANGED", `${frontendUrl()}/forgot-password`) });
  } catch (err) {
    app.log.error({ err: safeErrorSummary(err) }, "Password changed email failed");
  }
}

const usable = (token: string, purpose: EmailTokenPurpose) => ({
  tokenHash: hashToken(token),
  purpose,
  expiresAt: { gt: new Date() },
});

export async function findEmailToken(token: string, purpose: EmailTokenPurpose) {
  return prisma.emailToken.findFirst({
    where: usable(token, purpose),
    select: { user: { select: { id: true, email: true } } },
  });
}

// Uses the link up. False if it is wrong, expired, another user's, or was just used.
export async function consumeEmailToken(
  tx: Prisma.TransactionClient,
  token: string,
  purpose: EmailTokenPurpose,
  userId: string,
): Promise<boolean> {
  const { count } = await tx.emailToken.deleteMany({ where: { ...usable(token, purpose), userId } });
  return count === 1;
}

export async function markEmailVerified(tx: Prisma.TransactionClient, userId: string) {
  await tx.user.updateMany({
    where: { id: userId, emailVerifiedAt: null },
    data: { emailVerifiedAt: new Date() },
  });
}
