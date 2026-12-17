import type { FastifyRequest } from "fastify";

// Per-route limits for @fastify/rate-limit (registered in app.ts with global: false).
// shortcut: the store is in memory, so each API instance counts on its own; use a
// shared store (e.g. Redis) once more than one instance serves traffic. Behind a proxy,
// set Fastify's trustProxy so request.ip is the client, not the proxy.

// Login: per client IP and account, so guessing one account's password is slow while
// other people behind the same IP can still sign in. Runs after body parsing.
export const loginRateLimit = {
    max: 10,
    timeWindow: "15 minutes",
    hook: "preHandler" as const,
    keyGenerator: (request: FastifyRequest) => {
        const email = (request.body as { email?: unknown } | undefined)?.email;
        return `${request.ip}|${typeof email === "string" ? email.trim().toLowerCase() : ""}`;
    },
};

export const registerRateLimit = { max: 20, timeWindow: "1 hour" };

// Invitation token routes (verify, accept, reject): per client IP.
export const tokenRouteRateLimit = { max: 30, timeWindow: "15 minutes" };

// Each call emails an address the caller chooses: keep it from becoming a spam relay.
export const invitationEmailRateLimit = { max: 20, timeWindow: "1 hour" };
