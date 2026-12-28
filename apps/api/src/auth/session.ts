import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { prisma } from "../db";
import type { Prisma } from "../generated/prisma/client";
import { safeErrorSummary } from "../storage/safe-error";

const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

function generateSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function createSession(userId: string, db: Prisma.TransactionClient = prisma) {
  const token = generateSessionToken();
  const tokenHash = hashSessionToken(token);

  const expiresAt = new Date(
    Date.now() + SESSION_TTL_SECONDS * 1000,
  );

  const session = await db.session.create({
    data: {
      tokenHash,
      userId,
      expiresAt,
    },
  });

  return {
    token,
    session,
  };
}

export async function validateSessionToken(token: string) {
  const tokenHash = hashSessionToken(token);

  const session = await prisma.session.findUnique({
    where: { tokenHash },
    include: {
      user: {
        select: {
          id: true,
          email: true,
          emailVerifiedAt: true,
          createdAt: true,
          updatedAt: true,
        },
      },
    },
  });

  if (!session) {
    return null;
  }

  if (Date.now() >= session.expiresAt.getTime()) {
    // deleteMany: another request may have deleted it already.
    await prisma.session.deleteMany({
      where: { id: session.id },
    });
    return null;
  }

  const { user, ...sessionData } = session;
  return { session: sessionData, user };
}

// Run after a sign-in has been saved, without waiting: a failed cleanup must not fail the sign-in.
export async function deleteExpiredSessions(app: FastifyInstance) {
  try {
    await prisma.session.deleteMany({ where: { expiresAt: { lte: new Date() } } });
  } catch (err) {
    app.log.error({ err: safeErrorSummary(err) }, "Expired session cleanup failed");
  }
}

export async function invalidateSessionToken(token: string) {
  const tokenHash = hashSessionToken(token);
  await prisma.session.deleteMany({
    where: { tokenHash },
  });
}
