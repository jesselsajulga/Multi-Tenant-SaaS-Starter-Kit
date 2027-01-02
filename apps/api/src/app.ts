import Fastify from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import { folderRoutes } from "./folders/routes";
import { authRoutes } from "./auth/routes";
import { organizationRoutes } from "./organizations/routes";
import { memberRoutes } from "./members/routes";
import { projectRoutes } from "./projects/routes";
import { webhookRoutes } from "./webhooks/routes";
import { billingRoutes } from "./billing/routes";
import { invitationRoutes } from "./invitations/routes";
import { auditRoutes } from "./audit/routes";
import { featureFlagsRoutes } from "./feature-flags/routes";
import { ssoRoutes } from "./auth/sso/routes";
import { notificationRoutes } from "./notifications/routes.js";
import { fileRoutes } from "./files/routes";
import { aiRoutes } from "./ai/routes";
import { safeErrorSummary, safeStackFrames } from "./storage/safe-error";

import rawBody from "fastify-raw-body";
import rateLimit from "@fastify/rate-limit";
import type { FastifyRequest } from "fastify";

// Request log entry without the query string: invitation tokens and SSO callback
// code/state travel in it.
export function serializeRequestForLog(request: FastifyRequest) {
  return {
    method: request.method,
    url: request.url.split("?")[0],
    host: request.host,
    remoteAddress: request.ip,
    remotePort: request.socket?.remotePort,
  };
}

// Rate limiting is on by default; the test suite (NODE_ENV=test) registers and logs in
// many users from one address, so it is off there unless a test turns it on.
export function buildApp({ rateLimiting = process.env.NODE_ENV !== "test" } = {}) {
  const app = Fastify({
    logger: { serializers: { req: serializeRequestForLog } },
  });

  if (rateLimiting) {
    // global: false, so only routes with a config.rateLimit are limited (see rate-limits.ts).
    app.register(rateLimit, { global: false });
  }

  app.register(cors, {
    origin: process.env.FRONTEND_URL || "http://localhost:3000",
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "x-organization-id"],
  });

  // Centralized Error Sanitization
  app.setErrorHandler((error: any, request, reply) => {
    const statusCode = typeof error?.statusCode === "number" ? error.statusCode : 500;

    // Never log the raw error: S3, driver and SDK errors carry access key IDs, request
    // signatures, connection details or row values (see storage/safe-error.ts). A 4xx
    // message is logged because it is already sent to the client.
    request.log.error(
      {
        err: safeErrorSummary(error),
        statusCode,
        message: statusCode < 500 && typeof error?.message === "string" ? error.message : undefined,
        frames: safeStackFrames(error),
      },
      "Request failed"
    );

    // Client/validation errors (4xx): preserve informative message and status code
    if (statusCode >= 400 && statusCode < 500) {
      return reply.status(statusCode).send({
        error: error?.message || "Bad Request",
      });
    }

    // Server errors (5xx): in production, sanitize to prevent database/driver/stack trace leakage
    if (process.env.NODE_ENV === "production") {
      return reply.status(500).send({
        error: "Internal Server Error",
      });
    }

    // In non-production environments, retain error message for debugging
    return reply.status(statusCode).send({
      error: error?.message || "Internal Server Error",
      statusCode,
    });
  });

  // Enable raw body for stripe webhook signatures
  app.register(rawBody, {
    field: "rawBody",
    global: false,
    encoding: "utf8",
    runFirst: true
  });

  app.get("/health", async () => {
    return {
      status: "ok",
    };
  });

  app.register(cookie);

  app.register(authRoutes);
  app.register(organizationRoutes);
  app.register(memberRoutes);
  app.register(projectRoutes);
  app.register(invitationRoutes);
  app.register(billingRoutes);
  app.register(webhookRoutes);
  app.register(auditRoutes);
  app.register(featureFlagsRoutes);
  app.register(ssoRoutes);
  app.register(notificationRoutes);
  app.register(folderRoutes);
  app.register(fileRoutes);
  app.register(aiRoutes);

  return app;
}
