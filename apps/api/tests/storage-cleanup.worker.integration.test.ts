import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SUITE_LOCK_TIMEOUT_MS, testDatabaseUrl, useIsolatedTestDatabase } from "./isolated-db";

// The worker claims every due job in the table and this suite deletes all jobs,
// so it only runs against a verified isolated database, holding the suite lock
// (see ./isolated-db) so no other suite shares the table meanwhile.

const { deleteStoredObject } = vi.hoisted(() => ({ deleteStoredObject: vi.fn() }));
vi.mock("../src/storage/service", () => ({ deleteStoredObject, listStoredObjects: vi.fn() }));
vi.mock("../src/storage/client", () => ({ storageBucket: "saas-files" }));

type Worker = typeof import("../src/workers/storage-cleanup.worker");
type Db = typeof import("../src/db");

describe.skipIf(!testDatabaseUrl)("storage cleanup worker against Postgres", () => {
    // Every row this suite creates belongs to this fixture org.
    const fixtures = { organizationId: "org-1" };
    let verifiedIsolated = false;
    let releaseSuiteLock: (() => Promise<void>) | undefined;
    let prisma: Db["prisma"];
    let tenantDb: Db["tenantDb"];
    let adminDb: typeof import("./admin-db").adminDb;
    let worker: Worker;

    beforeAll(async () => {
        releaseSuiteLock = await useIsolatedTestDatabase();
        verifiedIsolated = true;
        ({ prisma, tenantDb } = await import("../src/db"));
        ({ adminDb } = await import("./admin-db"));
        worker = await import("../src/workers/storage-cleanup.worker");
    }, SUITE_LOCK_TIMEOUT_MS);

    afterAll(async () => {
        await prisma?.$disconnect();
        await releaseSuiteLock?.();
    });

    beforeEach(async () => {
        // Belt and braces: never wipe a table that was not verified above.
        if (!verifiedIsolated) throw new Error("Test database isolation not verified");
        vi.clearAllMocks();
        deleteStoredObject.mockReset().mockResolvedValue(undefined);
        // Table-wide: leftovers from other suites would otherwise be claimed here.
        await adminDb.storageCleanupJob.deleteMany();
    });

    const quiet = { info: () => {}, warn: () => {}, error: () => {} };
    // Small S3 deadline so short leases pass the lease/batch validation.
    const fast = { deleteTimeoutMs: 1_000, staleLockMs: 60_000, logger: quiet };
    const longAgo = () => new Date(Date.now() - 60 * 60 * 1000);
    const run = (options: Parameters<Worker["processStorageCleanupBatch"]>[0] = {}) =>
        worker.processStorageCleanupBatch({ ...fast, ...options });
    const onlyJob = async () => (await prisma.storageCleanupJob.findMany({ where: fixtures }))[0];

    function seed(count: number, overrides: Record<string, unknown> = {}) {
        return prisma.storageCleanupJob.createMany({
            data: Array.from({ length: count }, (_, i) => ({
                storageKey: `org-1/project-1/file-${i}`,
                bucket: "saas-files",
                organizationId: "org-1",
                projectId: "project-1",
                ...overrides,
            })),
        });
    }

    it("concurrent workers process every job exactly once", async () => {
        await seed(30);
        let inFlight = 0;
        let maxInFlight = 0;
        deleteStoredObject.mockImplementation(async () => {
            maxInFlight = Math.max(maxInFlight, ++inFlight);
            await new Promise((resolve) => setTimeout(resolve, 10));
            inFlight--;
        });

        const drain = async () => {
            while ((await run({ batchSize: 3 })).claimed > 0) {
                // keep claiming until the queue is empty
            }
        };
        await Promise.all(Array.from({ length: 6 }, drain));

        // Workers really overlapped, so their claims competed for the same rows.
        expect(maxInFlight).toBeGreaterThan(1);
        const keys = deleteStoredObject.mock.calls.map(([key]) => key);
        expect(keys).toHaveLength(30);
        expect(new Set(keys).size).toBe(30);
        const jobs = await prisma.storageCleanupJob.findMany({ where: fixtures });
        expect(jobs.every((j) => j.status === "COMPLETED" && j.lockToken === null && j.attempts === 1)).toBe(true);
    });

    it("a stale worker's late failure cannot overwrite the takeover's result", async () => {
        await seed(1);
        let failStaleWorker!: (error: Error) => void;
        deleteStoredObject.mockImplementationOnce(
            () => new Promise((_, reject) => (failStaleWorker = reject))
        );
        const staleWorker = run();
        await vi.waitFor(() => expect(deleteStoredObject).toHaveBeenCalledTimes(1));
        expect((await onlyJob()).lockToken).toEqual(expect.any(String));

        await prisma.storageCleanupJob.updateMany({ where: fixtures, data: { lockedAt: longAgo() } });
        expect(await run()).toMatchObject({ claimed: 1, completed: 1 });

        failStaleWorker(new Error("late failure from stale worker"));
        expect(await staleWorker).toMatchObject({ claimed: 1, lostLock: 1, retried: 0, failed: 0 });
        expect(await onlyJob()).toMatchObject({ status: "COMPLETED", attempts: 2, lastError: null, lockToken: null });
    });

    it("a late successful delete corrects a job failed while it was in flight", async () => {
        await seed(1);
        let finishSlowDelete!: () => void;
        deleteStoredObject.mockImplementationOnce(
            () => new Promise<void>((resolve) => (finishSlowDelete = resolve))
        );
        const slowWorker = run({ maxAttempts: 2 });
        await vi.waitFor(() => expect(deleteStoredObject).toHaveBeenCalledTimes(1));

        // Lease expired repeatedly: the claim step gives up on it as outcome-unknown.
        await prisma.storageCleanupJob.updateMany({ where: fixtures, data: { lockedAt: longAgo(), attempts: 2 + worker.LEASE_EXPIRY_ALLOWANCE } });
        const giveUp = await run({ maxAttempts: 2 });
        expect(giveUp.failedJobIds).toHaveLength(1);
        expect(await onlyJob()).toMatchObject({ status: "FAILED", lastError: expect.stringContaining("outcome unknown") });

        finishSlowDelete();
        expect(await slowWorker).toMatchObject({ completed: 1 });
        expect(await onlyJob()).toMatchObject({ status: "COMPLETED", lastError: null });
    });

    it("an unsaved final attempt is reclaimed rather than failed", async () => {
        // A worker deleted on its last attempt but could not save COMPLETED, or crashed.
        await seed(1, { status: "PROCESSING", lockedAt: longAgo(), lockToken: "crashed-worker", attempts: 3 });

        const result = await run({ maxAttempts: 3 });

        expect(result).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
        expect(await onlyJob()).toMatchObject({ status: "COMPLETED", attempts: 4, lockToken: null });
    });

    it("a reclaimed job that then hits a real S3 error on its last attempt is FAILED with that error", async () => {
        await seed(1, { status: "PROCESSING", lockedAt: longAgo(), lockToken: "crashed-worker", attempts: 3 });
        deleteStoredObject.mockRejectedValueOnce(Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }));

        const result = await run({ maxAttempts: 3 });

        expect(result.failedJobIds).toHaveLength(1);
        expect(await onlyJob()).toMatchObject({ status: "FAILED", lastError: "AccessDenied (status=403); details withheld", lockToken: null });
    });

    it("does not reclaim a job whose lease is still valid", async () => {
        await seed(1, { status: "PROCESSING", lockedAt: new Date(), lockToken: "live-worker", attempts: 1 });

        expect((await run()).claimed).toBe(0);
        expect((await onlyJob()).lockToken).toBe("live-worker");
    });

    it("fails, without deleting, jobs whose lease kept expiring or that have no attempts left", async () => {
        await prisma.storageCleanupJob.createMany({
            data: [
                { storageKey: "crash-loop", bucket: "b", organizationId: "org-1", projectId: "project-1", status: "PROCESSING", lockedAt: longAgo(), lockToken: "dead", attempts: 3 + worker.LEASE_EXPIRY_ALLOWANCE },
                { storageKey: "pending", bucket: "b", organizationId: "org-1", projectId: "project-1", attempts: 3, lastError: "earlier error" },
            ],
        });

        const result = await run({ maxAttempts: 3 });

        expect(result).toMatchObject({ claimed: 0, failed: 2 });
        expect(deleteStoredObject).not.toHaveBeenCalled();
        const jobs = await prisma.storageCleanupJob.findMany({ where: fixtures, orderBy: { storageKey: "asc" } });
        expect(jobs.map((j) => [j.storageKey, j.status, j.lastError, j.lockToken])).toEqual([
            ["crash-loop", "FAILED", "Lease expired on repeated attempts; deletion outcome unknown", null],
            ["pending", "FAILED", "earlier error", null],
        ]);
    });

    it("backs off a failed job so it is not retried immediately", async () => {
        await seed(1);
        deleteStoredObject.mockRejectedValueOnce(new Error("storage down"));

        expect(await run({ baseDelayMs: 60_000 })).toMatchObject({ retried: 1 });
        expect(await run()).toMatchObject({ claimed: 0 });
        const job = await onlyJob();
        expect(job).toMatchObject({ status: "PENDING", attempts: 1, lastError: "Error; details withheld", lockToken: null });
        expect(job.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    });

    it("releases unprocessed claims on shutdown without spending their attempts", async () => {
        await seed(3);
        const controller = new AbortController();
        deleteStoredObject.mockImplementationOnce(async () => controller.abort());

        const result = await run({ signal: controller.signal });

        expect(result).toMatchObject({ claimed: 3, completed: 1, released: 2 });
        const jobs = await prisma.storageCleanupJob.findMany({ where: { ...fixtures, status: "PENDING" } });
        expect(jobs).toHaveLength(2);
        expect(jobs.every((j) => j.attempts === 0 && j.lockToken === null && j.lockedAt === null)).toBe(true);
    });

    it("a lease-recovered job released at shutdown keeps its final attempt (D1)", async () => {
        await prisma.storageCleanupJob.createMany({
            data: [
                // Claimed first (earliest nextAttemptAt); its delete triggers shutdown.
                { storageKey: "org-1/project-1/first", bucket: "saas-files", organizationId: "org-1", projectId: "project-1", nextAttemptAt: new Date(0) },
                // Crashed on its last attempt; reclaimed under the lease allowance.
                { storageKey: "org-1/project-1/recovered", bucket: "saas-files", organizationId: "org-1", projectId: "project-1", status: "PROCESSING", lockedAt: longAgo(), lockToken: "crashed-worker", attempts: 3 },
            ],
        });
        const controller = new AbortController();
        deleteStoredObject.mockImplementationOnce(async () => controller.abort());

        expect(await run({ maxAttempts: 3, signal: controller.signal })).toMatchObject({ claimed: 2, completed: 1, released: 1 });
        const released = await prisma.storageCleanupJob.findUniqueOrThrow({ where: { storageKey: "org-1/project-1/recovered" } });
        expect(released).toMatchObject({ status: "PROCESSING", attempts: 3, lockToken: null, lockedAt: new Date(0) });

        // Before the fix this run failed the job ("no attempts left") without deleting.
        expect(await run({ maxAttempts: 3 })).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
        expect(deleteStoredObject).toHaveBeenLastCalledWith("org-1/project-1/recovered", "saas-files", expect.anything());
        const done = await prisma.storageCleanupJob.findUniqueOrThrow({ where: { storageKey: "org-1/project-1/recovered" } });
        expect(done).toMatchObject({ status: "COMPLETED", attempts: 4 });
    });

    it("refuses out-of-scope keys and foreign buckets without deleting (R1)", async () => {
        await prisma.storageCleanupJob.createMany({
            data: [
                { storageKey: "org-2/project-9/victim", bucket: "saas-files", organizationId: "org-1", projectId: "project-1" },
                { storageKey: "org-1/project-1/elsewhere", bucket: "other-bucket", organizationId: "org-1", projectId: "project-1" },
                { storageKey: "org-1/project-1/ok", bucket: "saas-files", organizationId: "org-1", projectId: "project-1" },
            ],
        });

        const result = await run();

        expect(result).toMatchObject({ claimed: 3, completed: 1, failed: 2, retried: 0 });
        expect(deleteStoredObject).toHaveBeenCalledExactlyOnceWith("org-1/project-1/ok", "saas-files", expect.anything());
        const jobs = await prisma.storageCleanupJob.findMany({ where: fixtures, orderBy: { storageKey: "asc" } });
        expect(jobs.map((j) => [j.storageKey, j.status, j.lockToken, j.lastError?.slice(0, 18) ?? null])).toEqual([
            ["org-1/project-1/elsewhere", "FAILED", null, "Rejected: bucket \""],
            ["org-1/project-1/ok", "COMPLETED", null, null],
            ["org-2/project-9/victim", "FAILED", null, "Rejected: storageK"],
        ]);
        // Terminal: a later batch does not pick them up again.
        expect((await run()).claimed).toBe(0);
    });

    it("requeued FAILED jobs are processed again", async () => {
        await seed(1, { status: "FAILED", attempts: 10, lastError: "old outage" });

        expect(await worker.requeueFailedStorageCleanupJobs()).toBe(1);
        expect(await run()).toMatchObject({ claimed: 1, completed: 1 });
        expect(await onlyJob()).toMatchObject({ status: "COMPLETED", attempts: 1 });
    });

    it("accepts a role that bypasses RLS and reports the FAILED backlog", async () => {
        await seed(2, { status: "FAILED" });

        expect(await worker.verifyStorageCleanupAccess()).toEqual({ failedJobs: 2 });
    });

    it("rejects a role subject to forced RLS (app_user)", async () => {
        await expect(
            tenantDb.$transaction(async (tx) => {
                await tx.$executeRaw`SET LOCAL ROLE app_user`;
                return worker.verifyStorageCleanupAccess(tx);
            })
        ).rejects.toThrow('Database role "app_user" is subject to row-level security');
    });
});
