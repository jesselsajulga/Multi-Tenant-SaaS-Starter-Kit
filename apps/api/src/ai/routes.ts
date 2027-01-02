import type { FastifyInstance } from "fastify";
import { authenticateRequest } from "../auth/authenticate";
import { authorizeOrganizationAccess } from "../auth/authorize";
import { searchRateLimit } from "../rate-limits";
import { safeErrorSummary } from "../storage/safe-error";
import { AI_NOT_ENABLED, hasAiAccess } from "./access";
import { aiOrgParamsSchema, searchSchema } from "./schema";
import { searchDocuments } from "./search";

export async function aiRoutes(app: FastifyInstance) {
  // Whether to show AI features. Each AI route checks access again itself.
  app.get("/organizations/:organizationId/ai", async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) return reply.status(401).send({ error: "Unauthorized" });

    const params = aiOrgParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send({ error: "Invalid organization ID" });
    const access = await authorizeOrganizationAccess(params.data.organizationId, auth.user.id);
    if (access.error !== undefined) {
      return reply.status(access.status).send({ error: access.error, code: access.code });
    }

    return reply.send({ enabled: await hasAiAccess(access.orgId) });
  });

  // POST, so the query is not in the logged URL.
  app.post("/organizations/:organizationId/search", { config: { rateLimit: searchRateLimit } }, async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) return reply.status(401).send({ error: "Unauthorized" });

    const params = aiOrgParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send({ error: "Invalid organization ID" });
    const access = await authorizeOrganizationAccess(params.data.organizationId, auth.user.id);
    if (access.error !== undefined) {
      return reply.status(access.status).send({ error: access.error, code: access.code });
    }
    if (!(await hasAiAccess(access.orgId))) return reply.status(403).send(AI_NOT_ENABLED);

    const body = searchSchema.safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Enter a question of up to 500 characters" });
    const { results, keywordOnly, embeddingError } = await searchDocuments(access.orgId, body.data.query);
    if (embeddingError) {
      app.log.warn({ err: safeErrorSummary(embeddingError) }, "Search fell back to keywords");
    }
    return reply.send({ results, keywordOnly });
  });
}
