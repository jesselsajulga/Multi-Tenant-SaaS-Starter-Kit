import { Prisma } from "../generated/prisma/client";
import { prisma } from "../db";
import { createAuditLog } from "../audit/logger";
import { storageBucket } from "./client";
import { lockForProjectDeletion, uploadWindowClosesAt, UPLOAD_WINDOW_MS } from "./lifecycle";

const BATCH_SIZE = 100;

type Candidate = {
    id: string;
    organizationId: string;
    projectId: string;
    storageKey: string;
    name: string;
    originalName: string;
    mimeType: string;
    size: bigint;
    createdAt: Date;
};

// An upload that was never completed: once its URL can no longer write (expiry + grace,
// see uploadWindowClosesAt), its row is removed, its object joins the cleanup queue and
// a system audit entry records it. Runs as the worker's role, across all tenants.
// Returns how many uploads were expired.
export async function expireAbandonedUploads(options: { signal?: AbortSignal } = {}): Promise<number> {
    let expired = 0;
    while (!options.signal?.aborted) {
        const candidates = await prisma.file.findMany({
            where: { status: "PENDING", createdAt: { lte: new Date(Date.now() - UPLOAD_WINDOW_MS) } },
            orderBy: { createdAt: "asc" },
            take: BATCH_SIZE,
            select: {
                id: true, organizationId: true, projectId: true, storageKey: true,
                name: true, originalName: true, mimeType: true, size: true, createdAt: true,
            },
        });

        const byProject = new Map<string, Candidate[]>();
        for (const file of candidates) {
            const key = `${file.organizationId}/${file.projectId}`;
            byProject.set(key, [...(byProject.get(key) ?? []), file]);
        }

        let batchExpired = 0;
        for (const files of byProject.values()) {
            batchExpired += await expireInProject(files);
        }
        expired += batchExpired;

        // A full batch that expired nothing is all in-flight completions: try next run.
        if (candidates.length < BATCH_SIZE || batchExpired === 0) break;
    }
    return expired;
}

async function expireInProject(files: Candidate[]): Promise<number> {
    const { organizationId, projectId } = files[0];

    return prisma.$transaction(async (tx) => {
        // Project deletion, organization deletion, upload creation and single-file delete
        // take these locks too. Without them a deletion that already queued a job for a
        // key, and has yet to delete its row, would deadlock with this transaction.
        await lockForProjectDeletion(tx, organizationId, projectId);

        // Still PENDING, and not being completed right now: a completion holding the row
        // is skipped and wins (its conditional update to READY no longer matches here).
        const locked = await tx.$queryRaw<{ id: string }[]>`
            SELECT "id" FROM "File"
            WHERE "id" IN (${Prisma.join(files.map((file) => file.id))})
              AND "status" = 'PENDING'::"FileStatus"
            FOR UPDATE SKIP LOCKED
        `;
        const lockedIds = new Set(locked.map((row) => row.id));
        const expiring = files.filter((file) => lockedIds.has(file.id));
        if (expiring.length === 0) return 0;

        await tx.storageCleanupJob.createMany({
            data: expiring.map((file) => ({
                storageKey: file.storageKey,
                bucket: storageBucket,
                organizationId,
                projectId,
                nextAttemptAt: uploadWindowClosesAt(file.createdAt),
            })),
            // A deletion or reconciliation may have queued this key already.
            skipDuplicates: true,
        });

        for (const file of expiring) {
            await createAuditLog(tx, {
                organizationId,
                actorId: null,
                action: "FILE_UPLOAD_EXPIRED",
                resourceType: "File",
                resourceId: file.id,
                metadata: {
                    name: file.name,
                    originalName: file.originalName,
                    mimeType: file.mimeType,
                    size: Number(file.size),
                    projectId,
                    storageKey: file.storageKey,
                },
            });
        }

        await tx.file.deleteMany({ where: { id: { in: [...lockedIds] } } });
        return expiring.length;
    });
}
