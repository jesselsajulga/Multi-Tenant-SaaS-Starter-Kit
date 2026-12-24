import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { SUITE_LOCK_TIMEOUT_MS, testDatabaseUrl, useIsolatedTestDatabase } from "./isolated-db";
import { createTestOrg, createTestUser } from "./test-utils";

// Upload/deletion races through the real routes and real Postgres locks. Runs only
// against a verified isolated database, holding the suite lock (see ./isolated-db).

const { createUploadUrl, getStoredObjectMetadata, deleteStoredObject, listStoredObjects, readBucketOwner, claimBucketOwner, auditHook } = vi.hoisted(() => ({
    createUploadUrl: vi.fn(),
    getStoredObjectMetadata: vi.fn(),
    deleteStoredObject: vi.fn(),
    listStoredObjects: vi.fn(),
    readBucketOwner: vi.fn(),
    claimBucketOwner: vi.fn(),
    // Runs inside the route's transaction just before its audit row is written.
    auditHook: { current: null as null | ((tx: any, input: { action: string }) => Promise<void>) },
}));
vi.mock("../src/storage/service", () => ({
    createUploadUrl,
    getStoredObjectMetadata,
    deleteStoredObject,
    listStoredObjects,
    readBucketOwner,
    claimBucketOwner,
    BUCKET_OWNER_KEY: ".storage-owner.json",
    createDownloadUrl: vi.fn(),
}));
vi.mock("../src/audit/logger", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/audit/logger")>();
    return {
        ...actual,
        createAuditLog: async (tx: any, input: any) => {
            await auditHook.current?.(tx, input);
            return actual.createAuditLog(tx, input);
        },
    };
});

type Db = typeof import("../src/db");
type Lifecycle = typeof import("../src/storage/lifecycle");
type Tx = Parameters<Parameters<Db["prisma"]["$transaction"]>[0]>[0];

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
}

async function stillPending(promise: Promise<unknown>, ms = 400): Promise<boolean> {
    const timedOut = Symbol();
    return (await Promise.race([promise, new Promise((r) => setTimeout(() => r(timedOut), ms))])) === timedOut;
}

describe.skipIf(!testDatabaseUrl)("storage lifecycle races against Postgres", () => {
    let app: FastifyInstance;
    let prisma: Db["prisma"];
    let adminDb: typeof import("./admin-db").adminDb;
    let lifecycle: Lifecycle;
    let owner: Awaited<ReturnType<typeof createTestUser>>;
    let orgId: string;
    let projectId: string;

    let worker: typeof import("../src/workers/storage-cleanup.worker");
    let releaseSuiteLock: (() => Promise<void>) | undefined;

    beforeAll(async () => {
        releaseSuiteLock = await useIsolatedTestDatabase();
        ({ prisma } = await import("../src/db"));
        ({ adminDb } = await import("./admin-db"));
        lifecycle = await import("../src/storage/lifecycle");
        worker = await import("../src/workers/storage-cleanup.worker");
        const { buildApp } = await import("../src/app");
        app = buildApp();
        await app.ready();

        owner = await createTestUser(app, "lifecycle-owner");
        orgId = (await createTestOrg(app, owner.cookies, "Lifecycle Org")).organization.id;
    }, SUITE_LOCK_TIMEOUT_MS);

    afterAll(async () => {
        await app?.close();
        await prisma?.$disconnect();
        await releaseSuiteLock?.();
    });

    beforeEach(async () => {
        vi.clearAllMocks();
        auditHook.current = null;
        createUploadUrl.mockResolvedValue("http://storage.test/presigned-put");
        deleteStoredObject.mockReset().mockResolvedValue(undefined);
        // The bucket is claimed by this (isolated) database unless a test says otherwise.
        readBucketOwner.mockResolvedValue(JSON.stringify(await worker.databaseIdentity()));
        projectId = await createProject(orgId);
    });

    async function createProject(organizationId: string) {
        const res = await request(app.server)
            .post("/projects")
            .set("Cookie", owner.cookies)
            .set("x-organization-id", organizationId)
            .send({ name: `Lifecycle ${Date.now()}` });
        expect(res.status).toBe(201);
        return res.body.project.id;
    }

    const requestUpload = (pid = projectId, organizationId = orgId) =>
        request(app.server)
            .post(`/projects/${pid}/files/upload-url`)
            .set("Cookie", owner.cookies)
            .set("x-organization-id", organizationId)
            .send({ name: "a.txt", originalName: "a.txt", mimeType: "text/plain", size: 10 })
            .then((res) => res);

    const deleteProject = (pid = projectId) =>
        request(app.server)
            .delete(`/projects/${pid}`)
            .set("Cookie", owner.cookies)
            .set("x-organization-id", orgId)
            .then((res) => res);

    const completeUpload = (fileId: string, pid = projectId) =>
        request(app.server)
            .post(`/projects/${pid}/files/complete`)
            .set("Cookie", owner.cookies)
            .set("x-organization-id", orgId)
            .send({ fileId })
            .then((res) => res);

    // Runs `hold` in a transaction and keeps it open (locks held) until released.
    async function holdTransaction(hold: (tx: Tx) => Promise<void>, beforeCommit?: (tx: Tx) => Promise<void>) {
        const held = deferred();
        const release = deferred();
        const committed = adminDb.$transaction(
            async (tx) => {
                await hold(tx);
                held.resolve();
                await release.promise;
                await beforeCommit?.(tx);
            },
            { timeout: 20_000 }
        );
        await held.promise;
        return () => {
            release.resolve();
            return committed;
        };
    }

    const jobFor = (storageKey: string) =>
        prisma.storageCleanupJob.findUnique({ where: { storageKey } });

    it("project deletion defers cleanup until the file's upload URL can no longer write", async () => {
        const upload = await requestUpload();
        expect(upload.status).toBe(201);
        const { storageKey, createdAt } = upload.body.file;

        expect((await deleteProject()).status).toBe(200);

        // The file was never completed (interrupted upload): it still gets a cleanup path.
        const job = await jobFor(storageKey);
        expect(job).toMatchObject({ status: "PENDING", attempts: 0 });
        expect(job!.nextAttemptAt).toEqual(lifecycle.uploadWindowClosesAt(new Date(createdAt)));
        // URL expiry (5 min) + grace (15 min): not claimable by the worker until then.
        expect(job!.nextAttemptAt.getTime() - new Date(createdAt).getTime()).toBe(20 * 60_000);
    });

    it("an upload started during project deletion waits, then is refused with no row and no URL", async () => {
        const commitDeletion = await holdTransaction(
            (tx) => lifecycle.lockForProjectDeletion(tx, orgId, projectId),
            async (tx) => {
                await tx.project.delete({ where: { id: projectId } });
            }
        );

        const upload = requestUpload();
        expect(await stillPending(upload)).toBe(true);

        await commitDeletion();
        const res = await upload;
        expect(res.status).toBe(404);
        expect(res.body.uploadUrl).toBeUndefined();
        expect(await prisma.file.count({ where: { projectId } })).toBe(0);
    });

    it("project deletion waits for an in-flight upload and queues cleanup for its file", async () => {
        const storageKey = `${orgId}/${projectId}/in-flight`;
        // Simulates upload-url between its lock and commit.
        const commitUpload = await holdTransaction(async (tx) => {
            await lifecycle.lockForFileCreation(tx, orgId, projectId);
            await tx.file.create({
                data: { name: "f", originalName: "f", mimeType: "text/plain", size: 1n, storageKey, organizationId: orgId, projectId },
            });
        });

        const deletion = deleteProject();
        expect(await stillPending(deletion)).toBe(true);

        await commitUpload();
        expect((await deletion).status).toBe(200);
        // Without the lock, the deletion's file snapshot misses this row and the
        // cascade removes it with no cleanup job: a permanent orphan.
        expect(await jobFor(storageKey)).toMatchObject({ status: "PENDING", organizationId: orgId, projectId });
    });

    it("organization deletion waits for an in-flight upload and queues cleanup for its file", async () => {
        const otherOrgId = (await createTestOrg(app, owner.cookies, "Lifecycle Doomed Org")).organization.id;
        const otherProjectId = await createProject(otherOrgId);
        const storageKey = `${otherOrgId}/${otherProjectId}/in-flight`;
        const commitUpload = await holdTransaction(async (tx) => {
            await lifecycle.lockForFileCreation(tx, otherOrgId, otherProjectId);
            await tx.file.create({
                data: { name: "f", originalName: "f", mimeType: "text/plain", size: 1n, storageKey, organizationId: otherOrgId, projectId: otherProjectId },
            });
        });

        const deletion = request(app.server)
            .delete(`/organizations/${otherOrgId}`)
            .set("Cookie", owner.cookies)
            .then((res) => res);
        expect(await stillPending(deletion)).toBe(true);

        await commitUpload();
        expect((await deletion).status).toBe(204);
        const job = await jobFor(storageKey);
        expect(job).toMatchObject({ status: "PENDING", organizationId: otherOrgId, projectId: otherProjectId });
        expect(job!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 19 * 60_000);
    });

    it("an upload started during organization deletion is refused", async () => {
        const otherOrgId = (await createTestOrg(app, owner.cookies, "Lifecycle Doomed Org 2")).organization.id;
        const otherProjectId = await createProject(otherOrgId);
        const commitDeletion = await holdTransaction(
            (tx) => lifecycle.lockForOrganizationDeletion(tx, otherOrgId),
            async (tx) => {
                // Same audit-log immutability bypass the real deletion route sets.
                await tx.$executeRaw`SELECT set_config('app.allow_organization_deletion', 'true', TRUE)`;
                await tx.organization.delete({ where: { id: otherOrgId } });
            }
        );

        const upload = requestUpload(otherProjectId, otherOrgId);
        expect(await stillPending(upload)).toBe(true);

        await commitDeletion();
        const res = await upload;
        // Membership is gone with the org, so access is denied before any file work.
        expect([403, 404]).toContain(res.status);
        expect(res.body.uploadUrl).toBeUndefined();
        expect(await prisma.file.count({ where: { projectId: otherProjectId } })).toBe(0);
    });

    it("completing an upload after its project was deleted is refused; the object keeps its cleanup job", async () => {
        const upload = await requestUpload();
        const { id: fileId, storageKey } = upload.body.file;
        // The client's PUT lands late, after deletion.
        expect((await deleteProject()).status).toBe(200);
        getStoredObjectMetadata.mockResolvedValue({ size: 10, contentType: "text/plain" });

        const res = await completeUpload(fileId);

        expect(res.status).toBe(404);
        expect(await jobFor(storageKey)).toMatchObject({ status: "PENDING" });
    });

    it("duplicate and concurrent completions mark READY once", async () => {
        const upload = await requestUpload();
        const fileId = upload.body.file.id;
        getStoredObjectMetadata.mockResolvedValue({ size: 10, contentType: "text/plain" });

        const [a, b] = await Promise.all([completeUpload(fileId), completeUpload(fileId)]);
        expect([a.status, b.status].sort()).toEqual(expect.arrayContaining([200]));
        expect([a.status, b.status].every((s) => s === 200 || s === 409)).toBe(true);

        const again = await completeUpload(fileId);
        expect(again.status).toBe(200);
        expect(again.body.message).toBe("File upload already completed");

        const completions = await prisma.auditLog.count({
            where: { resourceId: fileId, action: "FILE_UPLOAD_COMPLETED" },
        });
        expect(completions).toBe(1);
    });

    const completedAudits = (fileId: string) =>
        prisma.auditLog.count({ where: { resourceId: fileId, action: "FILE_UPLOAD_COMPLETED" } });

    it("completion is atomic: an audit failure leaves the file PENDING, and a retry completes it once", async () => {
        const fileId = (await requestUpload()).body.file.id;
        getStoredObjectMetadata.mockResolvedValue({ size: 10, contentType: "text/plain" });
        auditHook.current = async (_tx, input) => {
            if (input.action === "FILE_UPLOAD_COMPLETED") throw new Error("audit unavailable");
        };

        const failed = await completeUpload(fileId);

        expect(failed.status).toBe(500);
        expect((await prisma.file.findUnique({ where: { id: fileId } }))!.status).toBe("PENDING");
        expect(await completedAudits(fileId)).toBe(0);

        auditHook.current = null;
        const retried = await completeUpload(fileId);

        expect(retried.status).toBe(200);
        expect(retried.body.message).toBe("File upload completed");
        expect(retried.body.file.status).toBe("READY");
        expect(await completedAudits(fileId)).toBe(1);
    });

    it("completion writes READY and its audit entry as app_user in the caller's tenant", async () => {
        const fileId = (await requestUpload()).body.file.id;
        getStoredObjectMetadata.mockResolvedValue({ size: 10, contentType: "text/plain" });
        let seen: unknown;
        auditHook.current = async (tx, input) => {
            if (input.action !== "FILE_UPLOAD_COMPLETED") return;
            seen = (
                await tx.$queryRaw`
                    SELECT current_user::text AS role, current_setting('app.current_tenant_id', true) AS tenant
                `
            )[0];
        };

        expect((await completeUpload(fileId)).status).toBe(200);
        expect(seen).toEqual({ role: "app_user", tenant: orgId });
    });

    it("deleting a single file while its upload URL is valid queues a deferred follow-up delete", async () => {
        const upload = await requestUpload();
        const { id: fileId, storageKey, createdAt } = upload.body.file;

        const res = await request(app.server)
            .delete(`/projects/${projectId}/files/${fileId}`)
            .set("Cookie", owner.cookies)
            .set("x-organization-id", orgId);

        expect(res.status).toBe(200);
        expect(deleteStoredObject).toHaveBeenCalledWith(storageKey, expect.any(String), {
            abortSignal: expect.any(AbortSignal),
        });
        const job = await jobFor(storageKey);
        expect(job).toMatchObject({ status: "PENDING", organizationId: orgId, projectId });
        expect(job!.nextAttemptAt).toEqual(lifecycle.uploadWindowClosesAt(new Date(createdAt)));
    });

    it("deleting a single file after its upload window closed queues nothing extra", async () => {
        const upload = await requestUpload();
        const { id: fileId, storageKey } = upload.body.file;
        await prisma.file.update({ where: { id: fileId }, data: { createdAt: new Date(Date.now() - 60 * 60_000) } });

        const res = await request(app.server)
            .delete(`/projects/${projectId}/files/${fileId}`)
            .set("Cookie", owner.cookies)
            .set("x-organization-id", orgId);

        expect(res.status).toBe(200);
        expect(await jobFor(storageKey)).toBeNull();
    });

    // ---- Route transaction semantics (explicit app_user transactions) ----

    const deleteFile = (fileId: string) =>
        request(app.server)
            .delete(`/projects/${projectId}/files/${fileId}`)
            .set("Cookie", owner.cookies)
            .set("x-organization-id", orgId)
            .then((res) => res);

    const whoAmI = async (tx: any) =>
        (await tx.$queryRaw`
            SELECT current_user::text AS role, current_setting('app.current_tenant_id', true) AS tenant
        `)[0];

    const onAudit = (action: string, run: (tx: any) => Promise<void>) => {
        auditHook.current = async (tx, input) => {
            if (input.action === action) await run(tx);
        };
    };

    it("upload-url writes its row and audit entry as app_user in the caller's tenant", async () => {
        let seen: unknown;
        onAudit("FILE_UPLOAD_INITIATED", async (tx) => { seen = await whoAmI(tx); });

        expect((await requestUpload()).status).toBe(201);
        expect(seen).toEqual({ role: "app_user", tenant: orgId });
    });

    it("upload-url is atomic: if the audit entry fails, no row is left and no URL is returned", async () => {
        onAudit("FILE_UPLOAD_INITIATED", async () => { throw new Error("audit unavailable"); });

        const res = await requestUpload();

        expect(res.status).toBe(500);
        expect(res.body.uploadUrl).toBeUndefined();
        expect(await prisma.file.count({ where: { projectId } })).toBe(0);
    });

    it("upload-url holds its advisory lock until commit, so a deletion sees the new row", async () => {
        const reached = deferred();
        const gate = deferred();
        // Pause the real route after its lock + insert, before commit.
        onAudit("FILE_UPLOAD_INITIATED", async () => { reached.resolve(); await gate.promise; });

        const upload = requestUpload();
        await reached.promise;
        const deletion = deleteProject();
        expect(await stillPending(deletion)).toBe(true);

        gate.resolve();
        const uploaded = await upload;
        expect(uploaded.status).toBe(201);
        expect((await deletion).status).toBe(200);
        expect(await jobFor(uploaded.body.file.storageKey)).toMatchObject({ status: "PENDING" });
    });

    // ---- Single-file deletion failure recovery ----

    it("single-file delete commits follow-up job, audit and row removal together as app_user", async () => {
        const { id: fileId, storageKey } = (await requestUpload()).body.file;
        let seen: unknown;
        onAudit("FILE_DELETED", async (tx) => { seen = await whoAmI(tx); });

        expect((await deleteFile(fileId)).status).toBe(200);

        expect(seen).toEqual({ role: "app_user", tenant: orgId });
        expect(await prisma.file.count({ where: { id: fileId } })).toBe(0);
        expect(await jobFor(storageKey)).toMatchObject({ status: "PENDING" });
    });

    it("a database failure after the object was deleted rolls back as a unit and keeps the key reachable", async () => {
        const { id: fileId, storageKey } = (await requestUpload()).body.file;
        onAudit("FILE_DELETED", async () => { throw new Error("database unavailable"); });

        const failed = await deleteFile(fileId);

        expect(failed.status).toBe(500);
        expect(deleteStoredObject).toHaveBeenCalledWith(storageKey, expect.any(String), {
            abortSignal: expect.any(AbortSignal),
        });
        // No partial state: the row survives (and still names the key), no job, no audit.
        expect(await prisma.file.count({ where: { id: fileId } })).toBe(1);
        expect(await jobFor(storageKey)).toBeNull();
        expect(await prisma.auditLog.count({ where: { resourceId: fileId, action: "FILE_DELETED" } })).toBe(0);

        // A late PUT may now recreate the object. The surviving row is its cleanup
        // path: retrying the delete removes it and queues the deferred follow-up.
        auditHook.current = null;
        expect((await deleteFile(fileId)).status).toBe(200);
        expect(deleteStoredObject).toHaveBeenCalledTimes(2);
        expect(await jobFor(storageKey)).toMatchObject({ status: "PENDING" });
    });

    it("a storage failure leaves the row and queues nothing", async () => {
        const { id: fileId, storageKey } = (await requestUpload()).body.file;
        deleteStoredObject.mockRejectedValueOnce(new Error("storage down"));

        expect((await deleteFile(fileId)).status).toBe(500);
        expect(await prisma.file.count({ where: { id: fileId } })).toBe(1);
        expect(await jobFor(storageKey)).toBeNull();
    });

    // ---- Reconciliation of objects created after their cleanup ----

    it("reopens cleanup for an object a slow PUT recreated after its project's cleanup completed", async () => {
        const { storageKey } = (await requestUpload()).body.file;
        expect((await deleteProject()).status).toBe(200);
        // The deferred job ran and completed; then the slow PUT finished.
        await prisma.storageCleanupJob.update({
            where: { storageKey },
            data: { status: "COMPLETED", completedAt: new Date(), attempts: 1, nextAttemptAt: new Date(0) },
        });
        listStoredObjects.mockResolvedValueOnce({ keys: [storageKey] });

        expect(await worker.reconcileOrphanedObjects()).toMatchObject({ requeued: 1, queued: 0 });

        const job = await jobFor(storageKey);
        expect(job).toMatchObject({ status: "PENDING", attempts: 0, lockToken: null, completedAt: null });
        expect(job!.lastError).toContain("reappeared");
        expect(job!.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it("queues an object whose File row is gone and that has no job at all", async () => {
        // e.g. a slow PUT finishing after a single-file delete whose window had closed.
        const storageKey = `${orgId}/${projectId}/${randomUUID()}`;
        listStoredObjects.mockResolvedValueOnce({ keys: [storageKey] });

        expect(await worker.reconcileOrphanedObjects()).toMatchObject({ queued: 1 });
        expect(await jobFor(storageKey)).toMatchObject({ status: "PENDING", organizationId: orgId, projectId });
    });

    it("never touches an object whose File row exists, even mid-upload", async () => {
        const { storageKey } = (await requestUpload()).body.file; // PENDING upload, not completed
        listStoredObjects.mockResolvedValueOnce({ keys: [storageKey] });

        expect(await worker.reconcileOrphanedObjects()).toMatchObject({ referenced: 1, queued: 0, requeued: 0 });
        expect(await jobFor(storageKey)).toBeNull();
    });

    it("leaves a deletion's deferred job alone instead of pulling it forward", async () => {
        const { storageKey } = (await requestUpload()).body.file;
        expect((await deleteProject()).status).toBe(200);
        const before = await jobFor(storageKey);
        listStoredObjects.mockResolvedValueOnce({ keys: [storageKey] });

        expect(await worker.reconcileOrphanedObjects()).toMatchObject({ queued: 0, requeued: 0 });
        expect(await jobFor(storageKey)).toEqual(before);
    });

    it("ignores keys outside the upload format", async () => {
        const keys = [`${orgId}/${projectId}/test-file`, "__lifecycle-probe__/x", `${orgId}/${randomUUID()}`];
        listStoredObjects.mockResolvedValueOnce({ keys });

        expect(await worker.reconcileOrphanedObjects()).toMatchObject({ scanned: 3, ignored: 3, queued: 0 });
        expect(await prisma.storageCleanupJob.count({ where: { storageKey: { in: keys } } })).toBe(0);
    });

    async function failedJobFor() {
        const { storageKey } = (await requestUpload()).body.file;
        expect((await deleteProject()).status).toBe(200);
        const job = await prisma.storageCleanupJob.update({
            where: { storageKey },
            data: { status: "FAILED", attempts: 10, lastError: "delete kept failing" },
        });
        return job;
    }

    it("recovers a FAILED job whose object was demonstrably recreated after the failure", async () => {
        const job = await failedJobFor();
        const writtenAt = new Date(job.updatedAt.getTime() + worker.RECREATION_CLOCK_SKEW_MS + 1_000);
        listStoredObjects.mockResolvedValueOnce({ keys: [job.storageKey], lastModified: new Map([[job.storageKey, writtenAt]]) });

        expect(await worker.reconcileOrphanedObjects()).toMatchObject({ recovered: 1, unresolved: 0 });
        expect(await jobFor(job.storageKey)).toMatchObject({ status: "PENDING", attempts: 0, lockToken: null });
        expect((await jobFor(job.storageKey))!.lastError).toContain("recreated");
    });

    it("leaves a FAILED job for an operator when its object predates the failure", async () => {
        const job = await failedJobFor();
        const writtenAt = new Date(job.updatedAt.getTime() - 60_000); // the delete itself failed
        listStoredObjects.mockResolvedValueOnce({ keys: [job.storageKey], lastModified: new Map([[job.storageKey, writtenAt]]) });

        expect(await worker.reconcileOrphanedObjects()).toMatchObject({ recovered: 0, unresolved: 1 });
        expect(await jobFor(job.storageKey)).toEqual(job);
    });

    describe("bucket ownership", () => {
        // Another real database in the same cluster (read-only catalog lookup). Derived from
        // the live cluster, not a hard-coded name, so this runs locally and in CI alike.
        async function otherDatabaseIdentity() {
            const self = await worker.databaseIdentity();
            const [other] = await prisma.$queryRaw<{ name: string; oid: string }[]>`
                SELECT datname AS name, oid::text AS oid FROM pg_database
                WHERE datname <> current_database() AND NOT datistemplate
                ORDER BY datname LIMIT 1
            `;
            expect(other).toBeDefined();
            return { ...self, database: other.name, databaseOid: other.oid };
        }
        const bucket = process.env.S3_BUCKET!;
        // Evaluated even when the suite is skipped (URL unset), so it must not throw then.
        const testDatabaseName = testDatabaseUrl ? decodeURIComponent(new URL(testDatabaseUrl).pathname.slice(1)) : "";

        it("the isolated database refuses to reconcile a bucket claimed by another database in the cluster", async () => {
            const storageKey = `${orgId}/${projectId}/${randomUUID()}`;
            readBucketOwner.mockResolvedValue(JSON.stringify(await otherDatabaseIdentity()));
            listStoredObjects.mockResolvedValue({ keys: [storageKey], lastModified: new Map() });

            await expect(worker.reconcileOrphanedObjects()).rejects.toThrow("claimed by a different database");
            expect(listStoredObjects).not.toHaveBeenCalled();
            expect(await jobFor(storageKey)).toBeNull();
        });

        it("refuses an unclaimed bucket", async () => {
            readBucketOwner.mockResolvedValue(null);

            await expect(worker.reconcileOrphanedObjects()).rejects.toThrow("has no owner marker");
            expect(listStoredObjects).not.toHaveBeenCalled();
        });

        it("the claim reads identity from the live connection and refuses a database name that is not it", async () => {
            const { claimStorageBucket } = await import("../src/storage/claim-bucket");
            const quiet = () => {};

            const other = (await otherDatabaseIdentity()).database;
            await expect(
                claimStorageBucket(["--bucket", bucket, "--database", other], quiet)
            ).rejects.toThrow(`does not match the connected database "${testDatabaseName}"`);
            expect(readBucketOwner).not.toHaveBeenCalled();
            expect(claimBucketOwner).not.toHaveBeenCalled();

            readBucketOwner.mockResolvedValueOnce(null);
            claimBucketOwner.mockResolvedValueOnce(true);
            expect(
                await claimStorageBucket(["--bucket", bucket, "--database", testDatabaseName], quiet)
            ).toBe("claimed");
            expect(JSON.parse(claimBucketOwner.mock.calls[0][0])).toEqual(await worker.databaseIdentity());
        });

        it("identifies itself by real cluster, name and oid", async () => {
            const self = await worker.databaseIdentity();
            expect(self.database).toBe(testDatabaseName);
            expect(self.cluster).toMatch(/^\d+$/);
            expect(self.databaseOid).not.toBe((await otherDatabaseIdentity()).databaseOid);
        });
    });

    // ---- Upload size binding and abandoned uploads ----

    describe("abandoned uploads", () => {
        let expiry: typeof import("../src/storage/upload-expiry");
        let windowMs: number;

        beforeAll(async () => {
            expiry = await import("../src/storage/upload-expiry");
            windowMs = lifecycle.uploadWindowClosesAt(new Date(0)).getTime();
        });

        const startUpload = async () => {
            const res = await requestUpload();
            expect(res.status).toBe(201);
            return res.body.file as { id: string; storageKey: string };
        };
        // Moves createdAt back so the upload window closed `ms - windowMs` ago.
        const age = async (fileId: string, ms: number) => {
            const createdAt = new Date(Date.now() - ms);
            await prisma.file.update({ where: { id: fileId }, data: { createdAt } });
            return createdAt;
        };
        const abandoned = async () => {
            const file = await startUpload();
            return { ...file, createdAt: await age(file.id, windowMs + 60_000) };
        };
        const fileRow = (id: string) => prisma.file.findUnique({ where: { id } });
        const expiredAudits = (id: string) =>
            prisma.auditLog.findMany({ where: { resourceId: id, action: "FILE_UPLOAD_EXPIRED" } });
        // Pauses the route's transaction just before it writes this audit action.
        const pauseAt = (action: string) => {
            const reached = deferred();
            const resume = deferred();
            onAudit(action, async () => {
                reached.resolve();
                await resume.promise;
            });
            return { reached: reached.promise, resume: resume.resolve };
        };

        it("upload-url signs the declared size and type, and returns the headers the PUT must carry", async () => {
            const res = await requestUpload();

            expect(res.status).toBe(201);
            expect(createUploadUrl).toHaveBeenCalledWith({
                storageKey: res.body.file.storageKey,
                contentType: "text/plain",
                contentLength: 10,
            });
            expect(res.body.uploadHeaders).toEqual({ "Content-Type": "text/plain", "Content-Length": "10" });
        });

        it("expires an upload whose window closed: row removed, object queued, system audit entry", async () => {
            const { id, storageKey, createdAt } = await abandoned();

            expect(await expiry.expireAbandonedUploads()).toBeGreaterThanOrEqual(1);

            expect(await fileRow(id)).toBeNull();
            expect(await jobFor(storageKey)).toMatchObject({
                status: "PENDING",
                attempts: 0,
                bucket: process.env.S3_BUCKET,
                organizationId: orgId,
                projectId,
                nextAttemptAt: lifecycle.uploadWindowClosesAt(createdAt),
            });
            const [audit] = await expiredAudits(id);
            expect(audit).toMatchObject({ organizationId: orgId, actorId: null, resourceType: "File" });
            expect(audit.metadata).toMatchObject({ actorType: "SYSTEM", storageKey, projectId, size: 10 });
        });

        it("leaves an upload whose window is still open, and completed files, alone", async () => {
            const open = await startUpload();
            await age(open.id, windowMs - 5_000);
            const done = await startUpload();
            getStoredObjectMetadata.mockResolvedValue({ size: 10, contentType: "text/plain" });
            expect((await completeUpload(done.id)).status).toBe(200);
            await age(done.id, windowMs + 60_000);

            await expiry.expireAbandonedUploads();

            expect(await fileRow(open.id)).toMatchObject({ status: "PENDING" });
            expect(await fileRow(done.id)).toMatchObject({ status: "READY" });
            expect(await jobFor(open.storageKey)).toBeNull();
            expect(await jobFor(done.storageKey)).toBeNull();
        });

        it.each([
            ["an oversized object", { size: 101 * 1024 * 1024, contentType: "text/plain" }],
            ["a wrong content type", { size: 10, contentType: "text/html" }],
        ])("%s is refused at completion and queued for deletion once the window closes", async (_case, stored) => {
            const { id, storageKey } = await startUpload();
            getStoredObjectMetadata.mockResolvedValue(stored);

            expect((await completeUpload(id)).status).toBe(400);
            expect(await fileRow(id)).toMatchObject({ status: "PENDING" });

            await age(id, windowMs + 60_000);
            await expiry.expireAbandonedUploads();
            expect(await fileRow(id)).toBeNull();
            expect(await jobFor(storageKey)).toMatchObject({ status: "PENDING" });
        });

        it("skips a file whose completion is in progress, without waiting; the completion wins", async () => {
            const { id, storageKey } = await abandoned();
            getStoredObjectMetadata.mockResolvedValue({ size: 10, contentType: "text/plain" });
            const completing = pauseAt("FILE_UPLOAD_COMPLETED");
            const completion = completeUpload(id);
            await completing.reached; // READY is written but not committed: the row is locked

            const sweep = expiry.expireAbandonedUploads();
            expect(await stillPending(sweep)).toBe(false);
            await sweep;

            completing.resume();
            expect((await completion).status).toBe(200);
            await expiry.expireAbandonedUploads();
            expect(await fileRow(id)).toMatchObject({ status: "READY" });
            expect(await jobFor(storageKey)).toBeNull();
            expect(await expiredAudits(id)).toHaveLength(0);
        });

        it("a completion that loses the race to expiry is refused, and the object stays queued", async () => {
            const { id, storageKey } = await abandoned();
            // Expiry commits between the completion's storage check and its update.
            getStoredObjectMetadata.mockImplementation(async () => {
                await expiry.expireAbandonedUploads();
                return { size: 10, contentType: "text/plain" };
            });

            expect((await completeUpload(id)).status).toBe(409);
            expect(await fileRow(id)).toBeNull();
            expect(await jobFor(storageKey)).toMatchObject({ status: "PENDING" });
        });

        it("concurrent sweeps expire each upload exactly once", async () => {
            const uploads = [await abandoned(), await abandoned(), await abandoned()];

            await Promise.all([1, 2, 3].map(() => expiry.expireAbandonedUploads()));

            for (const { id, storageKey } of uploads) {
                expect(await fileRow(id)).toBeNull();
                expect(await jobFor(storageKey)).toMatchObject({ status: "PENDING" });
                expect(await expiredAudits(id)).toHaveLength(1);
            }
        });

        it("waits for a project deletion in progress instead of deadlocking with it; one job per object", async () => {
            const { id, storageKey } = await abandoned();
            const deleting = pauseAt("PROJECT_DELETED");
            const deletion = deleteProject();
            await deleting.reached; // the deletion has queued its jobs and not yet cascaded

            const sweep = expiry.expireAbandonedUploads();
            expect(await stillPending(sweep)).toBe(true);

            deleting.resume();
            expect((await deletion).status).toBe(200);
            await sweep;
            expect(await fileRow(id)).toBeNull();
            expect(await jobFor(storageKey)).toMatchObject({ status: "PENDING" });
            expect(await expiredAudits(id)).toHaveLength(0);
        });

        it("waits for an organization deletion's lock", async () => {
            const { id } = await abandoned();
            const commit = await holdTransaction((tx) => lifecycle.lockForOrganizationDeletion(tx, orgId));

            const sweep = expiry.expireAbandonedUploads();
            expect(await stillPending(sweep)).toBe(true);

            await commit();
            await sweep;
            expect(await fileRow(id)).toBeNull();
        });

        it("waits for a single-file delete in progress instead of failing it", async () => {
            const { id } = await abandoned();
            const deleting = pauseAt("FILE_DELETED");
            const deletion = deleteFile(id);
            await deleting.reached;

            const sweep = expiry.expireAbandonedUploads();
            expect(await stillPending(sweep)).toBe(true);

            deleting.resume();
            expect((await deletion).status).toBe(200);
            await sweep;
            expect(await fileRow(id)).toBeNull();
            expect(await expiredAudits(id)).toHaveLength(0);
        });
    });
});
