import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";

import { AI_NOT_ENABLED, hasAiAccess } from "../ai/access";
import { authenticateRequest } from "../auth/authenticate";
import { authorizeRequest } from "../auth/authorize";
import { createAuditLog } from "../audit/logger";
import { notifyActivity } from "../notifications/service";
import { tenantDb } from "../db";
import { reindexRateLimit } from "../rate-limits";
import { storageBucket } from "../storage/client";
import {
    lockForFileCreation,
    lockForFileDeletion,
    uploadWindowClosesAt,
    UPLOAD_URL_EXPIRY_SECONDS,
    STORAGE_REQUEST_TIMEOUT_MS,
} from "../storage/lifecycle";

import {
    completeFileUploadSchema,
    createFileUploadSchema,
    fileIdParamsSchema,
    listProjectFilesQuerySchema,
    projectIdParamsSchema,
} from "./schema";

import {
    createUploadUrl,
    createDownloadUrl,
    getStoredObjectMetadata,
    deleteStoredObject,
} from "../storage/service";

function serializeFile(file: any) {
    return {
        ...file,
        size: Number(file.size),
    };
}

async function verifyTenantAccess(
    request: FastifyRequest,
    userId: string
) {
    return authorizeRequest(request, userId);
}

export async function fileRoutes(app: FastifyInstance) {

    // CREATE UPLOAD URL
    app.post("/projects/:projectId/files/upload-url", async (request, reply) => {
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

        const params = projectIdParamsSchema.safeParse(request.params);

        if (!params.success) {
            return reply.status(400).send({ error: "Invalid project ID" });
        }

        const result = createFileUploadSchema.safeParse(request.body);

        if (!result.success) {
            return reply.status(400).send({ error: "Invalid file data" });
        }

        const { projectId } = params.data;
        const { name, originalName, mimeType, size, folderId } = result.data;

        const project = await access.tenantPrisma.project.findUnique({
            where: { id: projectId },
            select: { id: true },
        });

        if (!project) {
            return reply.status(404).send({ error: "Project not found" });
        }

        if (folderId) {
            const folder = await access.tenantPrisma.folder.findFirst({
                where: {
                    id: folderId,
                    projectId,
                    organizationId: access.orgId,
                },
                select: { id: true },
            });

            if (!folder) {
                return reply.status(404).send({
                    error: "Folder not found in this project",
                });
            }
        }

        const storageKey = `${access.orgId}/${projectId}/${randomUUID()}`;

        const uploadUrl = await createUploadUrl({
            storageKey,
            contentType: mimeType,
            contentLength: size,
        });

        // One transaction as app_user (RLS applies), mirroring project deletion.
        const file = await tenantDb.$transaction(async (tx) => {
            await tx.$executeRaw`SET LOCAL ROLE app_user;`;
            await tx.$executeRaw`
                SELECT set_config('app.current_tenant_id', ${access.orgId}, TRUE)
            `;

            // Serialized with project/organization deletion: either the deletion sees
            // this row and queues its cleanup, or we see the project gone and the
            // signed URL is never returned.
            await lockForFileCreation(tx, access.orgId!, projectId);

            const projectStillExists = await tx.project.findFirst({
                where: { id: projectId, organizationId: access.orgId! },
                select: { id: true },
            });

            if (!projectStillExists) {
                return "project-gone" as const;
            }

            // Re-checked under the lock: a folder deleted since the check above would
            // otherwise fail the insert on its foreign key (a 500).
            if (folderId) {
                const folderStillExists = await tx.folder.findFirst({
                    where: { id: folderId, projectId, organizationId: access.orgId! },
                    select: { id: true },
                });

                if (!folderStillExists) {
                    return "folder-gone" as const;
                }
            }

            const createdFile = await tx.file.create({
                data: {
                    name,
                    originalName,
                    mimeType,
                    size: BigInt(size),
                    storageKey,
                    organizationId: access.orgId!,
                    projectId,
                    folderId: folderId ?? null,
                    uploadedById: auth.user.id,
                },
            });

            await createAuditLog(tx, {
                organizationId: access.orgId!,
                actorId: auth.user.id,
                actorSnapshot: { email: auth.user.email },
                action: "FILE_UPLOAD_INITIATED",
                resourceType: "File",
                resourceId: createdFile.id,
                metadata: {
                    name: createdFile.name,
                    originalName: createdFile.originalName,
                    size,
                    mimeType,
                    projectId,
                    folderId: folderId ?? null,
                },
            });

            return createdFile;
        });

        if (file === "project-gone") {
            // The project was deleted while this upload was being set up.
            return reply.status(404).send({ error: "Project not found" });
        }

        if (file === "folder-gone") {
            return reply.status(404).send({ error: "Folder not found in this project" });
        }

        return reply.status(201).send({
            file: serializeFile(file),
            uploadUrl,
            // Signed into uploadUrl: the PUT must send exactly these, or the store refuses it.
            uploadHeaders: { "Content-Type": mimeType, "Content-Length": String(size) },
            expiresIn: UPLOAD_URL_EXPIRY_SECONDS,
        });
    });


    // COMPLETE UPLOAD
    app.post("/projects/:projectId/files/complete", async (request, reply) => {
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

        const params = projectIdParamsSchema.safeParse(request.params);

        if (!params.success) {
            return reply.status(400).send({ error: "Invalid project ID" });
        }

        const result = completeFileUploadSchema.safeParse(request.body);

        if (!result.success) {
            return reply.status(400).send({ error: "Invalid upload completion data" });
        }

        const { projectId } = params.data;
        const { fileId } = result.data;

        const file = await access.tenantPrisma.file.findFirst({
            where: {
                id: fileId,
                projectId,
                organizationId: access.orgId,
            },
        });

        if (!file) {
            return reply.status(404).send({ error: "File not found" });
        }

        if (file.uploadedById !== auth.user.id) {
            return reply.status(403).send({
                error: "You cannot complete another user's upload",
            });
        }

        if (file.status === "READY") {
            return reply.status(200).send({
                file: serializeFile(file),
                message: "File upload already completed",
            });
        }

        // Bounded: the SDK has no request timeout, and a stalled store would hold this request.
        const storedObject = await getStoredObjectMetadata(file.storageKey, {
            abortSignal: AbortSignal.timeout(STORAGE_REQUEST_TIMEOUT_MS),
        });

        if (!storedObject) {
            return reply.status(400).send({
                error: "Uploaded file was not found in storage",
            });
        }

        if (storedObject.size !== Number(file.size)) {
            return reply.status(400).send({
                error: "Uploaded file size does not match the expected size",
            });
        }

        if (storedObject.contentType !== file.mimeType) {
            return reply.status(400).send({
                error: "Uploaded file content type does not match",
            });
        }

        // One explicit app_user transaction: READY and its audit entry commit or roll
        // back together (both writes in this one transaction).
        const updatedFile = await tenantDb.$transaction(async (tx) => {
            await tx.$executeRaw`SET LOCAL ROLE app_user;`;
            await tx.$executeRaw`
                SELECT set_config('app.current_tenant_id', ${access.orgId}, TRUE)
            `;

            const updateResult = await tx.file.updateMany({
                where: {
                    id: fileId,
                    projectId,
                    organizationId: access.orgId!,
                    uploadedById: auth.user.id,
                    status: "PENDING",
                },
                data: {
                    status: "READY",
                },
            });

            if (updateResult.count === 0) {
                return null;
            }

            const updated = await tx.file.findUnique({
                where: { id: fileId },
            });

            if (!updated) {
                return null;
            }

            await createAuditLog(tx, {
                organizationId: access.orgId!,
                actorId: auth.user.id,
                actorSnapshot: { email: auth.user.email },
                action: "FILE_UPLOAD_COMPLETED",
                resourceType: "File",
                resourceId: fileId,
                metadata: {
                    name: updated.name,
                    size: Number(updated.size),
                    projectId,
                },
            });

            return updated;
        });

        if (!updatedFile) {
            return reply.status(409).send({
                error: "Upload could not be completed. It may have already been changed.",
            });
        }

        await notifyActivity(app.log, {
            type: "FILE_UPLOADED",
            organizationId: access.orgId,
            actor: { id: auth.user.id, email: auth.user.email },
            itemName: updatedFile.name,
            projectId,
        });

        return reply.status(200).send({
            file: serializeFile(updatedFile),
            message: "File upload completed",
        });
    });


    // LIST PROJECT FILES
    app.get("/projects/:projectId/files", async (request, reply) => {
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

        const params = projectIdParamsSchema.safeParse(request.params);

        if (!params.success) {
            return reply.status(400).send({ error: "Invalid project ID" });
        }

        const query = listProjectFilesQuerySchema.safeParse(request.query);

        if (!query.success) {
            return reply.status(400).send({ error: "Invalid file filters" });
        }

        const { projectId } = params.data;
        const { folderId, root } = query.data;

        if (folderId && root === "true") {
            return reply.status(400).send({
                error: "Cannot combine folderId with root=true",
            });
        }

        const project = await access.tenantPrisma.project.findUnique({
            where: { id: projectId },
            select: { id: true },
        });

        if (!project) {
            return reply.status(404).send({ error: "Project not found" });
        }

        if (folderId) {
            const folder = await access.tenantPrisma.folder.findFirst({
                where: {
                    id: folderId,
                    projectId,
                    organizationId: access.orgId,
                },
                select: { id: true },
            });

            if (!folder) {
                return reply.status(404).send({ error: "Folder not found" });
            }
        }

        const files = await access.tenantPrisma.file.findMany({
            where: {
                projectId,
                organizationId: access.orgId,
                status: "READY",
                ...(folderId
                    ? { folderId }
                    : root === "true"
                        ? { folderId: null }
                        : {}),
            },
            orderBy: {
                createdAt: "desc",
            },
        });

        // Whether each file can be searched; null without AI access or for other file types.
        const indexes = files.length > 0 && (await hasAiAccess(access.orgId))
            ? await access.tenantPrisma.documentIndex.findMany({
                where: { fileId: { in: files.map(({ id }) => id) } },
                select: { fileId: true, status: true, failureCode: true },
            })
            : [];
        const indexOf = new Map(indexes.map(({ fileId, ...index }) => [fileId, index]));

        return reply.status(200).send({
            files: files.map((file) => ({ ...serializeFile(file), index: indexOf.get(file.id) ?? null })),
        });
    });

    // RETRY INDEXING A FILE FOR SEARCH
    app.post("/projects/:projectId/files/:fileId/reindex", { config: { rateLimit: reindexRateLimit } }, async (request, reply) => {
        const auth = await authenticateRequest(request);

        if (!auth) {
            return reply.status(401).send({ error: "Unauthorized" });
        }

        const access = await verifyTenantAccess(request, auth.user.id);

        if (access.error !== undefined) {
            return reply.status(access.status).send({ error: access.error, code: access.code });
        }

        const params = fileIdParamsSchema.safeParse(request.params);

        if (!params.success) {
            return reply.status(400).send({ error: "Invalid project or file ID" });
        }

        const { projectId, fileId } = params.data;

        if (!(await hasAiAccess(access.orgId))) {
            return reply.status(403).send(AI_NOT_ENABLED);
        }

        const file = await access.tenantPrisma.file.findFirst({
            where: { id: fileId, projectId, organizationId: access.orgId },
            select: { id: true },
        });

        if (!file) {
            return reply.status(404).send({ error: "File not found" });
        }

        const { count } = await access.tenantPrisma.documentIndex.updateMany({
            where: { fileId, status: "FAILED" },
            data: { status: "PENDING", failureCode: null, attempts: 0, nextAttemptAt: new Date() },
        });

        if (count === 0) {
            return reply.status(409).send({ error: "Only a file that failed can be processed again" });
        }

        return reply.status(200).send({ message: "File queued for processing" });
    });


    // GENERATE DOWNLOAD URL
    app.get("/projects/:projectId/files/:fileId/download-url", async (request, reply) => {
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

        const params = fileIdParamsSchema.safeParse(request.params);

        if (!params.success) {
            return reply.status(400).send({ error: "Invalid file parameters" });
        }

        const { projectId, fileId } = params.data;

        const file = await access.tenantPrisma.file.findFirst({
            where: {
                id: fileId,
                projectId,
                organizationId: access.orgId,
                status: "READY",
            },
        });

        if (!file) {
            return reply.status(404).send({ error: "File not found" });
        }

        const downloadUrl = await createDownloadUrl(file.storageKey, file.originalName);

        return reply.status(200).send({
            downloadUrl,
            expiresIn: 300,
        });
    });


    // DELETE FILE
    app.delete("/projects/:projectId/files/:fileId", async (request, reply) => {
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

        const params = fileIdParamsSchema.safeParse(request.params);

        if (!params.success) {
            return reply.status(400).send({ error: "Invalid file parameters" });
        }

        const { projectId, fileId } = params.data;

        const file = await access.tenantPrisma.file.findFirst({
            where: {
                id: fileId,
                projectId,
                organizationId: access.orgId,
            },
        });

        if (!file) {
            return reply.status(404).send({ error: "File not found" });
        }

        // Delete the stored object first. If this fails, retain the database record.
        await deleteStoredObject(file.storageKey, storageBucket, {
            abortSignal: AbortSignal.timeout(STORAGE_REQUEST_TIMEOUT_MS),
        });

        // Its upload URL may still be valid; a late PUT would recreate the object
        // with no row pointing at it. Queue a follow-up delete for after the window.
        const windowClosesAt = uploadWindowClosesAt(file.createdAt);

        // One transaction as app_user (tenantPrisma runs each call in its own
        // transaction): the follow-up job, audit entry and row removal commit together.
        // If it fails, the row survives and still leads to this key on a later delete,
        // project/organization deletion, or reconciliation.
        const deletedFile = await tenantDb.$transaction(async (tx) => {
            await tx.$executeRaw`SET LOCAL ROLE app_user;`;
            await tx.$executeRaw`
                SELECT set_config('app.current_tenant_id', ${access.orgId}, TRUE)
            `;
            await lockForFileDeletion(tx, access.orgId!, projectId);

            if (windowClosesAt > new Date()) {
                await tx.storageCleanupJob.createMany({
                    data: [{
                        storageKey: file.storageKey,
                        bucket: storageBucket,
                        organizationId: access.orgId!,
                        projectId,
                        nextAttemptAt: windowClosesAt,
                    }],
                    skipDuplicates: true,
                });
            }

            await createAuditLog(tx, {
                organizationId: access.orgId!,
                actorId: auth.user.id,
                actorSnapshot: { email: auth.user.email },
                action: "FILE_DELETED",
                resourceType: "File",
                resourceId: fileId,
                metadata: {
                    name: file.name,
                    originalName: file.originalName,
                    projectId,
                    size: Number(file.size),
                },
            });

            return tx.file.delete({
                where: { id: fileId },
            });
        });

        // An unfinished upload was never visible to anyone else.
        if (deletedFile.status === "READY") {
            await notifyActivity(app.log, {
                type: "FILE_DELETED",
                organizationId: access.orgId,
                actor: { id: auth.user.id, email: auth.user.email },
                itemName: file.name,
                projectId,
            });
        }

        return reply.status(200).send({
            message: "File deleted successfully",
        });
    });
}
