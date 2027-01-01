import type { FastifyRequest } from "fastify";
import { authenticateRequest } from "./auth/authenticate";

// Per-route limits for @fastify/rate-limit (registered in app.ts with global: false).
// shortcut: the store is in memory, so each API instance counts on its own; use a
// shared store (e.g. Redis) once more than one instance serves traffic. Behind a proxy,
// set Fastify's trustProxy so request.ip is the client, not the proxy.

const ipAndEmail = (request: FastifyRequest) => {
    const email = (request.body as { email?: unknown } | undefined)?.email;
    return `${request.ip}|${typeof email === "string" ? email.trim().toLowerCase() : ""}`;
};

// Login: per client IP and account, so guessing one account's password is slow while
// other people behind the same IP can still sign in. Runs after body parsing.
export const loginRateLimit = {
    max: 10,
    timeWindow: "15 minutes",
    hook: "preHandler" as const,
    keyGenerator: ipAndEmail,
};

export const registerRateLimit = { max: 20, timeWindow: "1 hour" };

// Reset emails: few per address, so nobody's inbox is flooded.
export const forgotPasswordRateLimit = {
    max: 5,
    timeWindow: "15 minutes",
    hook: "preHandler" as const,
    keyGenerator: ipAndEmail,
};

// Per client IP only: this route ignores the body, so a key from it would be the caller's choice.
export const resendVerificationRateLimit = { max: 5, timeWindow: "15 minutes" };

// Signed in, guessing the current password: per client IP.
export const changePasswordRateLimit = { max: 10, timeWindow: "15 minutes" };

// Invitation token routes (verify, accept, reject) and account links (verify email, reset password): per client IP.
export const tokenRouteRateLimit = { max: 30, timeWindow: "15 minutes" };

// Each call emails an address the caller chooses: keep it from becoming a spam relay.
export const invitationEmailRateLimit = { max: 20, timeWindow: "1 hour" };

// Each search pays for an embedding. Per user, so colleagues behind one address do not share it.
export const searchRateLimit = {
    max: 30,
    timeWindow: "1 minute",
    hook: "preHandler" as const,
    keyGenerator: async (request: FastifyRequest) => (await authenticateRequest(request))?.user.id ?? request.ip,
};

// A retry sends the whole document to Voyage again.
export const reindexRateLimit = { ...searchRateLimit, max: 10 };
