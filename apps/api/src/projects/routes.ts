import type { FastifyInstance, FastifyRequest } from "fastify";
import { authenticateRequest } from "../auth/authenticate";
import { createProjectSchema, updateProjectSchema } from "./schema";
import { tenantDb } from "../db";
import { createAuditLog } from "../audit/logger";
import { notifyActivity } from "../notifications/service";
import { authorizeRequest, type Role } from "../auth/authorize";
import { storageBucket } from "../storage/client";
import { lockForProjectDeletion, uploadWindowClosesAt } from "../storage/lifecycle";

async function verifyTenantAccess(request: FastifyRequest, userId: string, requiredRole?: Role) {
  return authorizeRequest(request, userId, requiredRole);
}

export async function projectRoutes(app: FastifyInstance) {
  // CREATE
  app.post("/projects", async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const access = await verifyTenantAccess(request, auth.user.id);
    if (access.error || !access.tenantPrisma || !access.orgId) {
      return reply.status(access.status || 400).send({ error: access.error, code: access.code });
    }

    const orgId = access.orgId;
    const tenantPrisma = access.tenantPrisma;

    const result = createProjectSchema.safeParse(request.body);
    if (!result.success) {
      return reply.status(400).send({ error: "Invalid project data" });
    }

    const project = await tenantPrisma.$transaction(async (tx) => {
      const p = await tx.project.create({
        data: {
          name: result.data.name,
          description: result.data.description,
          organizationId: orgId,
        },
      });

      await createAuditLog(tx, {
        organizationId: orgId,
        actorId: auth.user.id,
        actorSnapshot: { email: auth.user.email },
        action: "PROJECT_CREATED",
        resourceType: "Project",
        resourceId: p.id,
        metadata: {
          name: p.name,
          description: p.description,
        },
      });

      return p;
    });

    await notifyActivity(app.log, {
      type: "PROJECT_CREATED",
      organizationId: orgId,
      actor: { id: auth.user.id, email: auth.user.email },
      itemName: project.name,
    });

    return reply.status(201).send({ project });
  });

  // READ ALL
  app.get("/projects", async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const access = await verifyTenantAccess(request, auth.user.id);
    if (access.error || !access.tenantPrisma) {
      return reply.status(access.status || 400).send({ error: access.error, code: access.code });
    }

    // RLS handles the filtering automatically
    const projects = await access.tenantPrisma.project.findMany({
      orderBy: { createdAt: "desc" },
    });

    return reply.status(200).send({ projects });
  });

  // READ ONE
  app.get("/projects/:id", async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const access = await verifyTenantAccess(request, auth.user.id);
    if (access.error || !access.tenantPrisma) {
      return reply.status(access.status || 400).send({ error: access.error, code: access.code });
    }

    const { id } = request.params as { id: string };

    const project = await access.tenantPrisma.project.findUnique({
      where: { id },
    });

    if (!project) {
      return reply.status(404).send({ error: "Project not found" });
    }

    return reply.status(200).send({ project });
  });

  // UPDATE
  app.put("/projects/:id", async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const access = await verifyTenantAccess(request, auth.user.id, "OWNER");
    if (access.error || !access.tenantPrisma) {
      return reply.status(access.status || 400).send({ error: access.error, code: access.code });
    }

    const { id } = request.params as { id: string };

    const project = await access.tenantPrisma.project.findUnique({
      where: { id },
    });

    if (!project) {
      return reply.status(404).send({ error: "Project not found" });
    }

    const result = updateProjectSchema.safeParse(request.body);
    if (!result.success) {
      return reply.status(400).send({ error: "Invalid project data" });
    }

    const updatedProject = await access.tenantPrisma.$transaction(async (tx) => {
      const p = await tx.project.update({
        where: { id },
        data: result.data,
      });

      // Record audit log for project update
      await createAuditLog(tx, {
        organizationId: access.orgId!,
        actorId: auth.user.id,
        actorSnapshot: { email: auth.user.email },
        action: "PROJECT_UPDATED",
        resourceType: "Project",
        resourceId: id,
        metadata: {
          name: p.name,
          description: p.description,
        },
      });

      return p;
    });

    return reply.status(200).send({ project: updatedProject });
  });

  // DELETE
  app.delete("/projects/:id", async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const access = await verifyTenantAccess(request, auth.user.id, "OWNER");
    if (access.error || !access.tenantPrisma || !access.orgId) {
      return reply.status(access.status || 400).send({
        error: access.error,
        code: access.code,
      });
    }

    const { id } = request.params as { id: string };

    const deletedProject = await tenantDb.$transaction(async (tx) => {
      // Apply tenant-level database permissions and RLS context.
      await tx.$executeRaw`SET LOCAL ROLE app_user;`;
      await tx.$executeRaw`
        SELECT set_config('app.current_tenant_id', ${access.orgId}, TRUE)
      `;

      // Wait for in-flight uploads to commit their File rows, and block new ones,
      // so the files collected below are complete.
      await lockForProjectDeletion(tx, access.orgId!, id);

      const project = await tx.project.findFirst({
        where: {
          id,
          organizationId: access.orgId,
        },
      });

      if (!project) {
        return null;
      }

      // Collect file storage keys before cascading database deletion.
      const files = await tx.file.findMany({
        where: {
          organizationId: access.orgId,
          projectId: id,
        },
        select: {
          storageKey: true,
          createdAt: true,
        },
      });

      // Queue object deletion in the same transaction, not before each file's
      // upload URL has stopped working.
      if (files.length > 0) {
        await tx.storageCleanupJob.createMany({
          data: files.map((file) => ({
            storageKey: file.storageKey,
            bucket: storageBucket,
            organizationId: access.orgId!,
            projectId: id,
            nextAttemptAt: uploadWindowClosesAt(file.createdAt),
          })),
          // A concurrent single-file delete may have queued a follow-up already.
          skipDuplicates: true,
        });
      }

      // Record the deletion before removing the project.
      await createAuditLog(tx, {
        organizationId: access.orgId,
        actorId: auth.user.id,
        actorSnapshot: { email: auth.user.email },
        action: "PROJECT_DELETED",
        resourceType: "Project",
        resourceId: id,
        metadata: {
          name: project.name,
          description: project.description,
          fileCount: files.length,
        },
      });

      await tx.project.delete({
        where: { id },
      });

      return project;
    });

    if (!deletedProject) {
      return reply.status(404).send({ error: "Project not found" });
    }

    await notifyActivity(app.log, {
      type: "PROJECT_DELETED",
      organizationId: access.orgId,
      actor: { id: auth.user.id, email: auth.user.email },
      itemName: deletedProject.name,
    });

    return reply.status(200).send({ message: "Project deleted" });
  });
}
