import type { PrismaClient } from "../generated/prisma/client";

type RawExecutor = Pick<PrismaClient, "$executeRaw">;

// How long a presigned upload URL stays valid.
export const UPLOAD_URL_EXPIRY_SECONDS = 5 * 60;

// Deadline for a storage call made while serving a request (the worker's delete default).
export const STORAGE_REQUEST_TIMEOUT_MS = 15_000;

// A PUT the store accepted just before its URL expired may still be streaming,
// and the API and storage clocks may disagree.
// shortcut: assumes an upload (max 100 MB) finishes within 15 min of URL expiry; a slower
// one can still land after cleanup. Upgrade to a per-project prefix sweep if limits grow.
const UPLOAD_GRACE_MS = 15 * 60_000;
export const UPLOAD_WINDOW_MS = UPLOAD_URL_EXPIRY_SECONDS * 1000 + UPLOAD_GRACE_MS;

// File rows are inserted after their URL is signed, so createdAt + expiry is at or
// after the moment the URL stops working. Cleanup must not run before this.
export function uploadWindowClosesAt(fileCreatedAt: Date): Date {
    return new Date(fileCreatedAt.getTime() + UPLOAD_WINDOW_MS);
}

// Transaction-scoped advisory locks that serialize file creation with project and
// organization deletion: a deletion either sees an in-flight file row (and queues
// its cleanup) or the file creation sees the project gone (and never hands out its
// URL). Always taken organization first, then project, so they cannot deadlock.
// Keys are namespaced: the folder trigger already locks hashtextextended(projectId, 0).
async function lock(tx: RawExecutor, key: string, mode: "shared" | "exclusive") {
    if (mode === "shared") {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`;
    } else {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    }
}

const orgKey = (organizationId: string) => `storage-lifecycle:org:${organizationId}`;
const projectKey = (projectId: string) => `storage-lifecycle:project:${projectId}`;

export async function lockForFileCreation(tx: RawExecutor, organizationId: string, projectId: string) {
    await lock(tx, orgKey(organizationId), "shared");
    await lock(tx, projectKey(projectId), "shared");
}

// It may queue a job for its key and then delete the row, like project deletion: so it
// is serialized with project-wide work (deletion, upload expiry), not with other files.
export const lockForFileDeletion = lockForFileCreation;

export async function lockForProjectDeletion(tx: RawExecutor, organizationId: string, projectId: string) {
    // The shared org lock also serializes this with deletion of the whole organization.
    await lock(tx, orgKey(organizationId), "shared");
    await lock(tx, projectKey(projectId), "exclusive");
}

export async function lockForOrganizationDeletion(tx: RawExecutor, organizationId: string) {
    await lock(tx, orgKey(organizationId), "exclusive");
}
