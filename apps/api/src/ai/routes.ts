import type { FastifyInstance } from "fastify";
import { authenticateRequest } from "../auth/authenticate";
import { authorizeOrganizationAccess } from "../auth/authorize";
import { hasAiAccess } from "./access";
import { aiOrgParamsSchema } from "./schema";

export async function aiRoutes(app: FastifyInstance) {
  // Whether to show AI features. Each AI route checks access again itself.
  app.get("/organizations/:organizationId/ai", async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) return reply.status(401).send({ error: "Unauthorized" });

    const { organizationId } = aiOrgParamsSchema.parse(request.params);
    const access = await authorizeOrganizationAccess(organizationId, auth.user.id);
    if (access.error !== undefined) {
      return reply.status(access.status).send({ error: access.error, code: access.code });
    }

    return reply.send({ enabled: await hasAiAccess(access.orgId) });
  });
}
