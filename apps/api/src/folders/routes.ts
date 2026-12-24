import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authenticateRequest } from "../auth/authenticate";
import { authorizeRequest } from "../auth/authorize";
import { createAuditLog } from "../audit/logger";
import { notifyActivity } from "../notifications/service";
import { createFolderSchema, listFoldersQuerySchema, updateFolderSchema } from "./schema";
import { collectFolderSubtree } from "./subtree";
import { tenantDb } from "../db";
import { storageBucket } from "../storage/client";
import { lockForProjectDeletion, uploadWindowClosesAt } from "../storage/lifecycle";
import { z } from "zod";

async function verifyTenantAccess(request: FastifyRequest, userId: string) {
    return authorizeRequest(request, userId);
}

const uuidSchema = z.string().uuid();

const CYCLE_ERROR = "A folder can't be moved into itself or one of its subfolders.";

// The folder_parent_scope_check trigger raises SQLSTATE 23514 for cycles. Prisma wraps
// driver errors at varying depths, so look for the code anywhere in the cause chain.
function isCheckViolation(error: unknown, depth = 0): boolean {
    if (!error || typeof error !== "object" || depth > 5) return false;
    const record = error as Record<string, unknown>;
    if (record.code === "23514" || record.originalCode === "23514") return true;
    return ["cause", "meta", "driverAdapterError"].some((key) =>
        isCheckViolation(record[key], depth + 1)
    );
}

// A move runs under the same lock as folder deletion, so a folder can't be moved into a
// subtree whose files a concurrent delete has already collected.
async function moveFolder(
    reply: FastifyReply,
    input: {
        orgId: string;
        projectId: string;
        folderId: string;
        data: { name?: string; parentId?: string | null };
        actor: { id: string; email: string };
    }
) {
    const { orgId, projectId, folderId, data, actor } = input;

    try {
        const outcome = await tenantDb.$transaction(async (tx) => {
            await tx.$executeRaw`SET LOCAL ROLE app_user;`;
            await tx.$executeRaw`
                SELECT set_config('app.current_tenant_id', ${orgId}, TRUE)
            `;
            await lockForProjectDeletion(tx, orgId, projectId);

            const folder = await tx.folder.findFirst({
                where: { id: folderId, projectId, organizationId: orgId },
            });

            if (!folder) {
                return { status: 404 as const, body: { error: "Folder not found" } };
            }

            if (data.parentId) {
                const parent = await tx.folder.findFirst({
                    where: { id: data.parentId, projectId, organizationId: orgId },
                    select: { id: true },
                });

                if (!parent) {
                    return {
                        status: 400 as const,
                        body: { error: "Parent folder not found in this project" },
                    };
                }
            }

            const updated = await tx.folder.update({
                where: { id: folderId },
                data,
            });

            await createAuditLog(tx, {
                organizationId: orgId,
                actorId: actor.id,
                actorSnapshot: { email: actor.email },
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

            return { status: 200 as const, body: { folder: updated } };
        });

        return reply.status(outcome.status).send(outcome.body);
    } catch (error) {
        if (isCheckViolation(error)) {
            return reply.status(409).send({ error: CYCLE_ERROR });
        }
        throw error;
    }
}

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

        await notifyActivity(app.log, {
            type: "FOLDER_CREATED",
            organizationId: access.orgId,
            actor: { id: auth.user.id, email: auth.user.email },
            itemName: folder.name,
            projectId,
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

        if (result.data.parentId !== undefined) {
            return moveFolder(reply, {
                orgId: access.orgId,
                projectId,
                folderId,
                data: result.data,
                actor: auth.user,
            });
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

        const orgId = access.orgId;

        // One raw transaction: the subtree's files are deleted and their objects queued
        // for cleanup atomically with the folders (File.folderId is SET NULL, so a plain
        // folder delete would move them to the project root instead).
        const result = await tenantDb.$transaction(async (tx) => {
            await tx.$executeRaw`SET LOCAL ROLE app_user;`;
            await tx.$executeRaw`
                SELECT set_config('app.current_tenant_id', ${orgId}, TRUE)
            `;

            // Same lock as project deletion: an upload into this subtree either committed
            // its File row (collected below) or runs after and finds the folder gone.
            await lockForProjectDeletion(tx, orgId, projectId);

            const folders = await tx.folder.findMany({
                where: { projectId, organizationId: orgId },
                select: { id: true, name: true, parentId: true },
            });
            const folder = folders.find((candidate) => candidate.id === folderId);

            if (!folder) {
                return null;
            }

            const subtree = collectFolderSubtree(folders, folderId);
            const files = await tx.file.findMany({
                where: { projectId, organizationId: orgId, folderId: { in: subtree } },
                select: { id: true, storageKey: true, createdAt: true },
            });

            if (files.length > 0) {
                await tx.storageCleanupJob.createMany({
                    data: files.map((file) => ({
                        storageKey: file.storageKey,
                        bucket: storageBucket,
                        organizationId: orgId,
                        projectId,
                        nextAttemptAt: uploadWindowClosesAt(file.createdAt),
                    })),
                    // A concurrent single-file delete may have queued a follow-up already.
                    skipDuplicates: true,
                });

                await tx.file.deleteMany({
                    where: { id: { in: files.map((file) => file.id) } },
                });
            }

            const counts = { folderCount: subtree.length - 1, fileCount: files.length };

            await createAuditLog(tx, {
                organizationId: orgId,
                actorId: auth.user.id,
                actorSnapshot: { email: auth.user.email },
                action: "FOLDER_DELETED",
                resourceType: "Folder",
                resourceId: folder.id,
                metadata: {
                    name: folder.name,
                    projectId,
                    parentId: folder.parentId,
                    ...counts,
                },
            });

            // Subfolders cascade.
            await tx.folder.delete({ where: { id: folderId } });

            return { name: folder.name, counts };
        });

        if (!result) {
            return reply.status(404).send({ error: "Folder not found" });
        }

        await notifyActivity(app.log, {
            type: "FOLDER_DELETED",
            organizationId: orgId,
            actor: { id: auth.user.id, email: auth.user.email },
            itemName: result.name,
            projectId,
        });

        return reply.status(200).send({
            message: "Folder deleted",
            ...result.counts,
        });
    });
}
