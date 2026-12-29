import type { FastifyInstance } from "fastify";

import { hashPassword, verifyPassword } from "./password";
import {
  registerSchema,
  loginSchema,
  verifyEmailSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  changePasswordSchema,
} from "./schema";
import { createSession, deleteExpiredSessions, invalidateSessionToken } from "./session";
import { setSessionCookie, clearSessionCookie, SESSION_COOKIE_NAME } from "./cookie";
import { authenticateRequest } from "./authenticate";
import { prisma } from "../db";
import { safeErrorSummary } from "../storage/safe-error";
import { sendAccountEmail, sendPasswordChangedEmail, findEmailToken, consumeEmailToken, markEmailVerified } from "./email-tokens";
import {
  loginRateLimit,
  registerRateLimit,
  forgotPasswordRateLimit,
  resendVerificationRateLimit,
  changePasswordRateLimit,
  tokenRouteRateLimit,
} from "../rate-limits";

const INVALID_LINK = { error: "This link is invalid or has expired. Request a new one." };

export async function authRoutes(app: FastifyInstance) {
  app.post("/auth/register", { config: { rateLimit: registerRateLimit } }, async (request, reply) => {
    const result = registerSchema.safeParse(request.body);

    if (!result.success) {
      return reply.status(400).send({
        error: "Invalid registration data",
      });
    }

    const { email, password } = result.data;

    const existingUser = await prisma.user.findUnique({
      where: {
        email,
      },
    });

    if (existingUser) {
      return reply.status(409).send({
        error: "Email is already registered",
      });
    }

    const passwordHash = await hashPassword(password);

    const user = await prisma.user.create({
      data: {
        email,
        passwordHash,
      },
      select: {
        id: true,
        email: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    // Not awaited: a slow mail server must not hold up sign-up. The app offers a resend.
    void sendAccountEmail(app, user, "VERIFY_EMAIL");

    return reply.status(201).send({
      user,
    });
  });

  app.post("/auth/login", { config: { rateLimit: loginRateLimit } }, async (request, reply) => {
    const result = loginSchema.safeParse(request.body);

    if (!result.success) {
      return reply.status(400).send({
        error: "Invalid login data",
      });
    }

    const { email, password } = result.data;

    const user = await prisma.user.findUnique({
      where: {
        email,
      },
    });

    if (!user) {
      return reply.status(401).send({
        error: "Invalid email or password",
      });
    }

    if (!user.passwordHash) {
      return reply.status(401).send({
        error: "Password login is unavailable for this account. Please use your identity provider.",
      });
    }

    const passwordValid = await verifyPassword(
      password,
      user.passwordHash,
    );

    if (!passwordValid) {
      return reply.status(401).send({
        error: "Invalid email or password",
      });
    }

    // Locks the user and re-checks the hash: if the password was reset while this request was
    // verifying the old one, no session may outlive that reset.
    const created = await prisma.$transaction(async (tx) => {
      const current = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM "User" WHERE id = ${user.id} AND "passwordHash" = ${user.passwordHash} FOR UPDATE`;
      return current.length === 1 ? createSession(user.id, tx) : null;
    });
    if (!created) {
      return reply.status(401).send({
        error: "Invalid email or password",
      });
    }

    void deleteExpiredSessions(app);
    setSessionCookie(reply, created.token);

    return reply.status(200).send({
      user: {
        id: user.id,
        email: user.email,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      },
    });
  });

  app.get("/auth/me", async (request, reply) => {
    const auth = await authenticateRequest(request);

    if (!auth) {
      return reply.status(401).send({
        error: "Unauthorized",
      });
    }

    const { user } = auth;
    const google = await prisma.identity.findFirst({
      where: { userId: user.id, provider: "google" },
      select: { id: true },
    });

    return reply.status(200).send({
      user: {
        id: user.id,
        email: user.email,
        emailVerified: user.emailVerifiedAt !== null,
        googleConnected: google !== null,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      },
    });
  });

  // Needs a session for the same account: otherwise someone could register another person's
  // address, and that person opening the link would verify it for them.
  app.post("/auth/verify-email", { config: { rateLimit: tokenRouteRateLimit } }, async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const result = verifyEmailSchema.safeParse(request.body);
    if (!result.success) {
      return reply.status(400).send(INVALID_LINK);
    }

    const { user } = auth;
    const verified = user.emailVerifiedAt !== null || await prisma.$transaction(async (tx) => {
      if (!(await consumeEmailToken(tx, result.data.token, "VERIFY_EMAIL", user.id))) return false;
      await markEmailVerified(tx, user.id);
      return true;
    });

    return verified
      ? reply.status(200).send({ message: "Email verified" })
      : reply.status(400).send(INVALID_LINK);
  });

  app.post("/auth/verify-email/resend", { config: { rateLimit: resendVerificationRateLimit } }, async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }
    if (auth.user.emailVerifiedAt) {
      return reply.status(409).send({ error: "Your email is already verified" });
    }

    const outcome = await sendAccountEmail(app, auth.user, "VERIFY_EMAIL");
    if (outcome === "waiting") {
      return reply.status(429).send({
        error: "We already sent you an email. Check your inbox, or try again in a few minutes.",
      });
    }
    return reply.status(200).send({ emailSent: outcome === "sent" });
  });

  app.post("/auth/forgot-password", { config: { rateLimit: forgotPasswordRateLimit } }, async (request, reply) => {
    const result = forgotPasswordSchema.safeParse(request.body);
    if (!result.success) {
      return reply.status(400).send({ error: "Enter a valid email address" });
    }

    // Looked up and sent after responding, so neither the answer nor its timing shows
    // whether the account exists.
    void prisma.user
      .findUnique({ where: { email: result.data.email }, select: { id: true, email: true } })
      .then((user) => user && sendAccountEmail(app, user, "RESET_PASSWORD"))
      .catch((err) => app.log.error({ err: safeErrorSummary(err) }, "Password reset request failed"));

    return reply.status(200).send({ message: "If an account exists for that address, a reset link is on its way." });
  });

  // The emailed link proves the user owns the address, so this also verifies it, and signs out
  // anyone who was using the account.
  app.post("/auth/reset-password", { config: { rateLimit: tokenRouteRateLimit } }, async (request, reply) => {
    const result = resetPasswordSchema.safeParse(request.body);
    if (!result.success) {
      return reply.status(400).send({ error: "Password must be at least 8 characters" });
    }

    const { token, password } = result.data;
    // Checked before hashing, which is deliberately slow.
    const found = await findEmailToken(token, "RESET_PASSWORD");
    if (!found) {
      return reply.status(400).send(INVALID_LINK);
    }

    const { user } = found;
    const passwordHash = await hashPassword(password);
    const reset = await prisma.$transaction(async (tx) => {
      if (!(await consumeEmailToken(tx, token, "RESET_PASSWORD", user.id))) return false;
      await tx.user.update({ where: { id: user.id }, data: { passwordHash } });
      await tx.session.deleteMany({ where: { userId: user.id } });
      await tx.emailToken.deleteMany({ where: { userId: user.id } });
      await markEmailVerified(tx, user.id);
      return true;
    });

    if (reset) void sendPasswordChangedEmail(app, user.email);
    return reset
      ? reply.status(200).send({ message: "Password updated" })
      : reply.status(400).send(INVALID_LINK);
  });

  app.post("/auth/change-password", { config: { rateLimit: changePasswordRateLimit } }, async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const result = changePasswordSchema.safeParse(request.body);
    if (!result.success) {
      return reply.status(400).send({ error: "New password must be at least 8 characters" });
    }

    const { currentPassword, newPassword } = result.data;
    const userId = auth.user.id;
    const saved = await prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
    if (!saved?.passwordHash) {
      return reply.status(400).send({ error: "This account has no password yet. Set one with a reset link." });
    }
    if (!(await verifyPassword(currentPassword, saved.passwordHash))) {
      return reply.status(400).send({ error: "Current password is incorrect" });
    }

    const passwordHash = await hashPassword(newPassword);
    const changed = await prisma.$transaction(async (tx) => {
      // Only if the password just checked is still the current one: a reset may have finished meanwhile.
      const { count } = await tx.user.updateMany({
        where: { id: userId, passwordHash: saved.passwordHash },
        data: { passwordHash },
      });
      if (count === 0) return false;
      await tx.session.deleteMany({ where: { userId, id: { not: auth.session.id } } });
      await tx.emailToken.deleteMany({ where: { userId, purpose: "RESET_PASSWORD" } });
      return true;
    });

    if (changed) void sendPasswordChangedEmail(app, auth.user.email);
    return changed
      ? reply.status(200).send({ message: "Password changed" })
      : reply.status(400).send({ error: "Current password is incorrect" });
  });

  app.post("/auth/logout", async (request, reply) => {
    const token = request.cookies[SESSION_COOKIE_NAME];
    
    if (token) {
      await invalidateSessionToken(token);
    }
    
    clearSessionCookie(reply);
    
    return reply.status(200).send({
      message: "Logged out successfully"
    });
  });
}
