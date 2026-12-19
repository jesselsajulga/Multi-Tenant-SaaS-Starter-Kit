import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";

import { prisma } from "../db";
import type { Prisma } from "../generated/prisma/client";
import { accountEmail, type EmailTokenPurpose } from "../email/account";
import { sendEmail } from "../email/transport";
import { createNotification } from "../notifications/service";
import { safeErrorSummary } from "../storage/safe-error";

const HOUR_MS = 60 * 60 * 1000;

const LINKS = {
  VERIFY_EMAIL: { path: "/verify-email", ttlMs: 24 * HOUR_MS },
  RESET_PASSWORD: { path: "/reset-password", ttlMs: HOUR_MS },
} satisfies Record<EmailTokenPurpose, object>;

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

// Emails a new one-time link, replacing any earlier one of the same purpose. Never throws, so
// callers may leave it running. Logs never carry the link (it grants access) or the address.
export async function sendAccountEmail(
  app: FastifyInstance,
  user: { id: string; email: string },
  purpose: EmailTokenPurpose,
): Promise<boolean> {
  try {
    const { path, ttlMs } = LINKS[purpose];
    const token = randomBytes(32).toString("hex");
    const data = { tokenHash: hashToken(token), expiresAt: new Date(Date.now() + ttlMs) };
    await prisma.emailToken.upsert({
      where: { userId_purpose: { userId: user.id, purpose } },
      create: { userId: user.id, purpose, ...data },
      update: data,
    });

    const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";
    await sendEmail({ to: user.email, ...accountEmail(purpose, `${frontendUrl}${path}?token=${token}`) });
    return true;
  } catch (err) {
    app.log.error({ err: safeErrorSummary(err) }, "Account email failed");
    return false;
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

// Invitations are only shown in-app to a verified email, so ones that arrived earlier get
// their notification now.
export async function markEmailVerified(tx: Prisma.TransactionClient, user: { id: string; email: string }) {
  const { count } = await tx.user.updateMany({
    where: { id: user.id, emailVerifiedAt: null },
    data: { emailVerifiedAt: new Date() },
  });
  if (count === 0) return;

  const invitations = await tx.organizationInvitation.findMany({
    where: { email: user.email, status: "PENDING", expiresAt: { gt: new Date() } },
    select: { id: true, inviter: { select: { email: true } }, organization: { select: { name: true } } },
  });
  for (const invitation of invitations) {
    await createNotification(tx, {
      userId: user.id,
      type: "MEMBER_INVITATION",
      title: "Workspace Invitation",
      message: `${invitation.inviter.email} has invited you to ${invitation.organization.name}.`,
      invitationId: invitation.id,
    });
  }
}
