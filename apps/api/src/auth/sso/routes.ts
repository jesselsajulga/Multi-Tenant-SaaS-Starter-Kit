import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { randomBytes, createHash } from "node:crypto";
import { getSsoProvider, type SsoProvider } from "./providers";
import { linkIdentityToUser, resolveIdentityToUser } from "./sso";
import { authenticateRequest } from "../authenticate";
import { verifyPassword } from "../password";
import { linkSsoSchema } from "../schema";
import { createSession, deleteExpiredSessions } from "../session";
import { setSessionCookie } from "../cookie";
import { prisma } from "../../db";
import { changePasswordRateLimit } from "../../rate-limits";
import { safeErrorSummary } from "../../storage/safe-error";

type SsoState = {
  state: string;
  nonce: string;
  pkceVerifier: string;
  provider: string;
  // Set when a signed-in user is connecting Google instead of signing in.
  linkUserId?: string;
};

// Codes that /login and /account know how to explain.
const FAILURE_CODES: Record<string, string> = {
  ACCOUNT_EXISTS_REQUIRES_LINKING: "account_exists_requires_linking",
  EMAIL_NOT_VERIFIED: "email_not_verified",
  EMAIL_MISMATCH: "google_email_mismatch",
  IDENTITY_IN_USE: "google_in_use",
};

// Sets the cookie the callback checks and returns the provider's address to send the browser to.
async function beginSso(reply: FastifyReply, ssoProvider: SsoProvider, provider: string, linkUserId?: string): Promise<string> {
  const state = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const pkceVerifier = randomBytes(32).toString("base64url");
  const pkceChallenge = createHash("sha256").update(pkceVerifier).digest("base64url");

  // Store state, nonce and verifier in an HttpOnly cookie to prevent CSRF
  const ssoState: SsoState = { state, nonce, pkceVerifier, provider, linkUserId };
  reply.setCookie("sso_state", JSON.stringify(ssoState), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 10, // 10 minutes
  });

  // Connecting needs the account with the matching address, not whichever one Google would reuse.
  return ssoProvider.getAuthorizationUrl(state, nonce, pkceChallenge, linkUserId !== undefined);
}

function readSsoState(cookie: string | undefined): SsoState | null {
  try {
    return cookie ? JSON.parse(cookie) : null;
  } catch {
    return null;
  }
}

export const ssoRoutes: FastifyPluginAsync = async (app) => {
  app.get<{
    Params: { provider: string };
  }>("/auth/sso/:provider", async (request, reply) => {
    const { provider } = request.params;
    const ssoProvider = getSsoProvider(provider);

    if (!ssoProvider) {
      return reply.status(404).send({ error: "Provider not supported" });
    }

    return reply.redirect(await beginSso(reply, ssoProvider, provider));
  });

  // Starts connecting the provider to the signed-in account; the callback below finishes it.
  app.post<{
    Params: { provider: string };
  }>("/auth/sso/:provider/link", { config: { rateLimit: changePasswordRateLimit } }, async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const { provider } = request.params;
    const ssoProvider = getSsoProvider(provider);
    if (!ssoProvider) {
      return reply.status(404).send({ error: "Provider not supported" });
    }

    const saved = await prisma.user.findUnique({ where: { id: auth.user.id }, select: { passwordHash: true } });
    if (!saved?.passwordHash) {
      return reply.status(400).send({ error: "This account has no password yet. Set one with a reset link." });
    }
    const body = linkSsoSchema.safeParse(request.body);
    if (!body.success || !(await verifyPassword(body.data.currentPassword, saved.passwordHash))) {
      return reply.status(400).send({ error: "Current password is incorrect" });
    }
    if (!auth.user.emailVerifiedAt) {
      return reply.status(400).send({ error: "Verify your email first." });
    }

    return reply.send({ url: await beginSso(reply, ssoProvider, provider, auth.user.id) });
  });

  app.get<{
    Params: { provider: string };
    Querystring: { code?: string; state?: string; error?: string };
  }>("/auth/sso/:provider/callback", async (request, reply) => {
    const { provider } = request.params;
    const { code, state, error } = request.query;
    const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";
    const ssoState = readSsoState(request.cookies.sso_state);
    const linkUserId = ssoState?.linkUserId;
    // Failures go back to the page the user started from, with a fixed code it knows how to explain.
    const fail = (reason: string) =>
      reply.redirect(`${frontendUrl}/${linkUserId ? "account" : "login"}?error=${reason}`);

    if (error) {
      return fail("sso_cancelled");
    }

    const ssoProvider = getSsoProvider(provider);
    if (!code || !state || !ssoProvider || !ssoState) {
      return fail("sso_failed");
    }

    if (ssoState.state !== state || ssoState.provider !== provider) {
      return fail("sso_failed");
    }

    // Clear the state cookie after successful validation
    reply.clearCookie("sso_state", { path: "/" });

    try {
      // Whoever asked to connect Google must still be the one signed in.
      if (linkUserId && (await authenticateRequest(request))?.user.id !== linkUserId) {
        return fail("sso_failed");
      }

      const redirectUri = process.env.GOOGLE_REDIRECT_URI || `http://localhost:4000/auth/sso/${provider}/callback`;
      const profile = await ssoProvider.exchangeCode(code, redirectUri, ssoState.nonce, ssoState.pkceVerifier);

      if (linkUserId) {
        await linkIdentityToUser(profile, provider, linkUserId);
        return reply.redirect(`${frontendUrl}/account`);
      }

      // Identity resolution logic (linking, creation)
      const user = await resolveIdentityToUser(profile, provider);

      // Issue standard local session, just like password login
      const { token } = await createSession(user.id);
      void deleteExpiredSessions(app);
      setSessionCookie(reply, token);

      // Redirect back to the frontend application
      return reply.redirect(`${frontendUrl}/organizations`);
    } catch (err: any) {
      if (Object.hasOwn(FAILURE_CODES, err.message)) {
        return fail(FAILURE_CODES[err.message]);
      }
      // Provider errors can carry codes and tokens: log only the sanitized summary.
      app.log.error({ err: safeErrorSummary(err) }, "SSO exchange failed");
      return fail("sso_failed");
    }
  });
};
