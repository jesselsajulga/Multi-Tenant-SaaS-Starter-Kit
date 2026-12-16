import type { FastifyInstance, FastifyRequest } from "fastify";
import { authenticateRequest } from "../auth/authenticate";
import { authorizeRequest } from "../auth/authorize";
import { createAuditLog } from "../audit/logger";
import { createFolderSchema, listFoldersQuerySchema, updateFolderSchema } from "./schema";
import { collectFolderSubtree } from "./subtree";
import { z } from "zod";

async function verifyTenantAccess(request: FastifyRequest, userId: string) {
    return authorizeRequest(request, userId);
}

const uuidSchema = z.string().uuid();

export async function folderRoutes(app: FastifyInstance) {
    // CREATE
    app.post("/projects/:projectId/folders", async (request, reply) => {
        const auth = await authenticateRequest(request);

        if (!auth) {
            return reply.status(401).send({ error: "Unauthorized" });
        }

        const access = await verifyTenantAccess(request, auth.user.id);

        if (access.error || !access.tenantPrisma || !access.orgId) {
            return reply.status(access.status || 400).send({
                error: access.error,
                code: access.code,
            });
        }

        const { projectId } = request.params as { projectId: string };

        if (!uuidSchema.safeParse(projectId).success) {
            return reply.status(400).send({ error: "Invalid project ID" });
        }

        const result = createFolderSchema.safeParse(request.body);

        if (!result.success) {
            return reply.status(400).send({ error: "Invalid folder data" });
        }

        const project = await access.tenantPrisma.project.findUnique({
            where: { id: projectId },
        });

        if (!project) {
            return reply.status(404).send({ error: "Project not found" });
        }

        if (result.data.parentId) {
            const parent = await access.tenantPrisma.folder.findFirst({
                where: {
                    id: result.data.parentId,
                    projectId,
                    organizationId: access.orgId,
                },
            });

            if (!parent) {
                return reply.status(400).send({
                    error: "Parent folder not found in this project",
                });
            }
        }

        const folder = await access.tenantPrisma.$transaction(async (tx) => {
            const createdFolder = await tx.folder.create({
                data: {
                    name: result.data.name,
                    organizationId: access.orgId!,
                    projectId,
                    parentId: result.data.parentId ?? null,
                },
            });

            await createAuditLog(tx, {
                organizationId: access.orgId!,
                actorId: auth.user.id,
                actorSnapshot: { email: auth.user.email },
                action: "FOLDER_CREATED",
                resourceType: "Folder",
                resourceId: createdFolder.id,
                metadata: {
                    name: createdFolder.name,
                    projectId,
                    parentId: createdFolder.parentId,
                },
            });

            return createdFolder;
        });

        return reply.status(201).send({ folder });
    });

    // READ ALL
    app.get("/projects/:projectId/folders", async (request, reply) => {
        const auth = await authenticateRequest(request);

        if (!auth) {
            return reply.status(401).send({ error: "Unauthorized" });
        }

        const access = await verifyTenantAccess(request, auth.user.id);

        if (access.error || !access.tenantPrisma || !access.orgId) {
            return reply.status(access.status || 400).send({
                error: access.error,
                code: access.code,
            });
        }

        const { projectId } = request.params as { projectId: string };

        if (!uuidSchema.safeParse(projectId).success) {
            return reply.status(400).send({ error: "Invalid project ID" });
        }

        const query = listFoldersQuerySchema.safeParse(request.query ?? {});

        if (!query.success) {
            return reply.status(400).send({
                error: "Invalid folder filters",
            });
        }

        const { parentId, all } = query.data;

        const project = await access.tenantPrisma.project.findUnique({
            where: { id: projectId },
        });

        if (!project) {
            return reply.status(404).send({ error: "Project not found" });
        }

        if (parentId) {
            const parent = await access.tenantPrisma.folder.findFirst({
                where: {
                    id: parentId,
                    projectId,
                    organizationId: access.orgId,
                },
            });

            if (!parent) {
                return reply.status(404).send({
                    error: "Parent folder not found",
                });
            }
        }

        if (all === "true") {
            const folders = await access.tenantPrisma.folder.findMany({
                where: { projectId, organizationId: access.orgId },
                select: { id: true, name: true, parentId: true },
                orderBy: { name: "asc" },
            });

            return reply.status(200).send({ folders });
        }

        const folders = await access.tenantPrisma.folder.findMany({
            where: {
                projectId,
                organizationId: access.orgId,
                parentId: parentId ?? null,
            },
            orderBy: { name: "asc" },
        });

        return reply.status(200).send({ folders });
    });

    // CONTENTS SUMMARY (used to word the delete confirmation)
    app.get("/projects/:projectId/folders/:folderId/contents-summary", async (request, reply) => {
        const auth = await authenticateRequest(request);

        if (!auth) {
            return reply.status(401).send({ error: "Unauthorized" });
        }

        const access = await verifyTenantAccess(request, auth.user.id);

        if (access.error || !access.tenantPrisma || !access.orgId) {
            return reply.status(access.status || 400).send({
                error: access.error,
                code: access.code,
            });
        }

        const { projectId, folderId } = request.params as {
            projectId: string;
            folderId: string;
        };

        if (!uuidSchema.safeParse(projectId).success || !uuidSchema.safeParse(folderId).success) {
            return reply.status(400).send({ error: "Invalid folder ID" });
        }

        const folders = await access.tenantPrisma.folder.findMany({
            where: { projectId, organizationId: access.orgId },
            select: { id: true, parentId: true },
        });

        if (!folders.some((folder) => folder.id === folderId)) {
            return reply.status(404).send({ error: "Folder not found" });
        }

        const subtree = collectFolderSubtree(folders, folderId);
        const fileCount = await access.tenantPrisma.file.count({
            where: {
                projectId,
                organizationId: access.orgId,
                folderId: { in: subtree },
            },
        });

        return reply.status(200).send({
            folderCount: subtree.length - 1,
            fileCount,
        });
    });

    // READ ONE
    app.get("/projects/:projectId/folders/:folderId", async (request, reply) => {
        const auth = await authenticateRequest(request);

        if (!auth) {
            return reply.status(401).send({ error: "Unauthorized" });
        }

        const access = await verifyTenantAccess(request, auth.user.id);

        if (access.error || !access.tenantPrisma || !access.orgId) {
            return reply.status(access.status || 400).send({
                error: access.error,
                code: access.code,
            });
        }

        const { projectId, folderId } = request.params as {
            projectId: string;
            folderId: string;
        };

        if (!uuidSchema.safeParse(projectId).success) {
            return reply.status(400).send({ error: "Invalid project ID" });
        }

        if (!uuidSchema.safeParse(folderId).success) {
            return reply.status(400).send({ error: "Invalid folder ID" });
        }

        const folder = await access.tenantPrisma.folder.findFirst({
            where: {
                id: folderId,
                projectId,
                organizationId: access.orgId,
            },
            include: {
                children: {
                    orderBy: { name: "asc" },
                },
                parent: true,
            },
        });

        if (!folder) {
            return reply.status(404).send({
                error: "Folder not found",
            });
        }

        return reply.status(200).send({ folder });
    });


    // UPDATE
    app.put("/projects/:projectId/folders/:folderId", async (request, reply) => {
        const auth = await authenticateRequest(request);

        if (!auth) {
            return reply.status(401).send({ error: "Unauthorized" });
        }

        const access = await verifyTenantAccess(request, auth.user.id);

        if (access.error || !access.tenantPrisma || !access.orgId) {
            return reply.status(access.status || 400).send({
                error: access.error,
                code: access.code,
            });
        }

        const { projectId, folderId } = request.params as {
            projectId: string;
            folderId: string;
        };

        if (!uuidSchema.safeParse(projectId).success) {
            return reply.status(400).send({ error: "Invalid project ID" });
        }

        if (!uuidSchema.safeParse(folderId).success) {
            return reply.status(400).send({ error: "Invalid folder ID" });
        }

        const result = updateFolderSchema.safeParse(request.body);

        if (!result.success) {
            return reply.status(400).send({ error: "Invalid folder data" });
        }

        const folder = await access.tenantPrisma.folder.findFirst({
            where: {
                id: folderId,
                projectId,
                organizationId: access.orgId,
            },
        });

        if (!folder) {
            return reply.status(404).send({ error: "Folder not found" });
        }

        // Verify the new parent belongs to the same project.
        if (result.data.parentId) {
            const parent = await access.tenantPrisma.folder.findFirst({
                where: {
                    id: result.data.parentId,
                    projectId,
                    organizationId: access.orgId,
                },
            });

            if (!parent) {
                return reply.status(400).send({
                    error: "Parent folder not found in this project",
                });
            }
        }

        const updatedFolder = await access.tenantPrisma.$transaction(async (tx) => {
            const updated = await tx.folder.update({
                where: { id: folderId },
                data: result.data,
            });

            await createAuditLog(tx, {
                organizationId: access.orgId!,
                actorId: auth.user.id,
                actorSnapshot: { email: auth.user.email },
                action: "FOLDER_UPDATED",
                resourceType: "Folder",
                resourceId: folderId,
                metadata: {
                    previousName: folder.name,
                    newName: updated.name,
                    previousParentId: folder.parentId,
                    newParentId: updated.parentId,
                    projectId,
                },
            });

            return updated;
        });

        return reply.status(200).send({ folder: updatedFolder });
    });

    // DELETE
    app.delete("/projects/:projectId/folders/:folderId", async (request, reply) => {
        const auth = await authenticateRequest(request);

        if (!auth) {
            return reply.status(401).send({ error: "Unauthorized" });
        }

        const access = await verifyTenantAccess(request, auth.user.id);

        if (access.error || !access.tenantPrisma || !access.orgId) {
            return reply.status(access.status || 400).send({
                error: access.error,
                code: access.code,
            });
        }

        const { projectId, folderId } = request.params as {
            projectId: string;
            folderId: string;
        };

        if (!uuidSchema.safeParse(projectId).success) {
            return reply.status(400).send({ error: "Invalid project ID" });
        }

        if (!uuidSchema.safeParse(folderId).success) {
            return reply.status(400).send({ error: "Invalid folder ID" });
        }

        const project = await access.tenantPrisma.project.findUnique({
            where: { id: projectId },
        });

        if (!project) {
            return reply.status(404).send({ error: "Project not found" });
        }

        const folder = await access.tenantPrisma.folder.findFirst({
            where: {
                id: folderId,
                projectId,
                organizationId: access.orgId,
            },
        });

        if (!folder) {
            return reply.status(404).send({ error: "Folder not found" });
        }

        await access.tenantPrisma.$transaction(async (tx) => {
            await createAuditLog(tx, {
                organizationId: access.orgId!,
                actorId: auth.user.id,
                actorSnapshot: { email: auth.user.email },
                action: "FOLDER_DELETED",
                resourceType: "Folder",
                resourceId: folder.id,
                metadata: {
                    name: folder.name,
                    projectId,
                    parentId: folder.parentId,
                },
            });

            await tx.folder.delete({
                where: { id: folderId },
            });
        });
        return reply.status(200).send({
            message: "Folder deleted",
        });
    });
}
