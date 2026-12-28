import type { FastifyPluginAsync } from "fastify";
import { randomBytes, createHash } from "node:crypto";
import { getSsoProvider } from "./providers";
import { resolveIdentityToUser } from "./sso";
import { createSession, deleteExpiredSessions } from "../session";
import { setSessionCookie } from "../cookie";
import { safeErrorSummary } from "../../storage/safe-error";

export const ssoRoutes: FastifyPluginAsync = async (app) => {
  app.get<{
    Params: { provider: string };
  }>("/auth/sso/:provider", async (request, reply) => {
    const { provider } = request.params;
    const ssoProvider = getSsoProvider(provider);

    if (!ssoProvider) {
      return reply.status(404).send({ error: "Provider not supported" });
    }

    const state = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    const pkceVerifier = randomBytes(32).toString("base64url");
    const pkceChallenge = createHash("sha256").update(pkceVerifier).digest("base64url");

    // Store state, nonce and verifier in an HttpOnly cookie to prevent CSRF
    const ssoState = JSON.stringify({ state, nonce, pkceVerifier, provider });
    reply.setCookie("sso_state", ssoState, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 10, // 10 minutes
    });

    const url = await ssoProvider.getAuthorizationUrl(state, nonce, pkceChallenge);
    return reply.redirect(url);
  });

  app.get<{
    Params: { provider: string };
    Querystring: { code?: string; state?: string; error?: string };
  }>("/auth/sso/:provider/callback", async (request, reply) => {
    const { provider } = request.params;
    const { code, state, error } = request.query;
    const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";
    // Failures go back to the login page with a fixed code it knows how to explain.
    const toLogin = (reason: "sso_cancelled" | "sso_failed" | "account_exists_requires_linking" | "email_not_verified") =>
      reply.redirect(`${frontendUrl}/login?error=${reason}`);

    if (error) {
      return toLogin("sso_cancelled");
    }

    if (!code || !state) {
      return toLogin("sso_failed");
    }

    const ssoProvider = getSsoProvider(provider);
    if (!ssoProvider) {
      return toLogin("sso_failed");
    }

    const ssoStateCookie = request.cookies.sso_state;
    if (!ssoStateCookie) {
      return toLogin("sso_failed");
    }

    let parsedState: { state: string; nonce: string; pkceVerifier: string; provider: string };
    try {
      parsedState = JSON.parse(ssoStateCookie);
    } catch (err) {
      return toLogin("sso_failed");
    }

    if (parsedState.state !== state || parsedState.provider !== provider) {
      return toLogin("sso_failed");
    }

    // Clear the state cookie after successful validation
    reply.clearCookie("sso_state", { path: "/" });

    try {
      const redirectUri = process.env.GOOGLE_REDIRECT_URI || `http://localhost:4000/auth/sso/${provider}/callback`;
      const profile = await ssoProvider.exchangeCode(code, redirectUri, parsedState.nonce, parsedState.pkceVerifier);

      // Identity resolution logic (linking, creation)
      const user = await resolveIdentityToUser(profile, provider);

      // Issue standard local session, just like password login
      const { token } = await createSession(user.id);
      void deleteExpiredSessions(app);
      setSessionCookie(reply, token);

      // Redirect back to the frontend application
      return reply.redirect(`${frontendUrl}/organizations`);
    } catch (err: any) {
      if (err.message === "ACCOUNT_EXISTS_REQUIRES_LINKING") {
        return toLogin("account_exists_requires_linking");
      }
      if (err.message === "EMAIL_NOT_VERIFIED") {
        return toLogin("email_not_verified");
      }
      // Provider errors can carry codes and tokens: log only the sanitized summary.
      app.log.error({ err: safeErrorSummary(err) }, "SSO exchange failed");
      return toLogin("sso_failed");
    }
  });
};
