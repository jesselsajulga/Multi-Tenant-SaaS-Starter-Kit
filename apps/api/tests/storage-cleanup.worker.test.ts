import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { queryRaw, updateMany, createMany, jobFindMany, fileFindMany, deleteStoredObject, listStoredObjects, identityQuery, readBucketOwner, expireAbandonedUploads } = vi.hoisted(() => ({
    expireAbandonedUploads: vi.fn(),
    queryRaw: vi.fn(),
    updateMany: vi.fn(),
    createMany: vi.fn(),
    jobFindMany: vi.fn(),
    fileFindMany: vi.fn(),
    deleteStoredObject: vi.fn(),
    listStoredObjects: vi.fn(),
    identityQuery: vi.fn(),
    readBucketOwner: vi.fn(),
}));

vi.mock("../src/db", () => ({
    prisma: {
        $transaction: vi.fn(async (callback) => callback({ $queryRaw: queryRaw })),
        $queryRaw: identityQuery,
        storageCleanupJob: { updateMany, createMany, findMany: jobFindMany },
        file: { findMany: fileFindMany },
    },
}));

vi.mock("../src/storage/service", () => ({
    BUCKET_OWNER_KEY: ".storage-owner.json",
    deleteStoredObject,
    listStoredObjects,
    readBucketOwner,
}));

vi.mock("../src/storage/client", () => ({
    storageBucket: "saas-files",
}));

vi.mock("../src/storage/upload-expiry", () => ({ expireAbandonedUploads }));

import {
    processStorageCleanupBatch,
    RECREATION_CLOCK_SKEW_MS,
    reconcileOrphanedObjects,
    requeueFailedStorageCleanupJobs,
    startStorageCleanupWorker,
    StorageRequestAbortedError,
} from "../src/workers/storage-cleanup.worker";

const ORG = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const uploadKey = (n: number) => `${ORG}/${PROJECT}/00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function job(id: string, attempts = 1, overrides: Record<string, unknown> = {}) {
    return {
        id,
        storageKey: `org-1/project-1/${id}`,
        bucket: "saas-files",
        organizationId: "org-1",
        projectId: "project-1",
        attempts,
        lockToken: `token-${id}`,
        previousStatus: "PENDING",
        ...overrides,
    };
}

// The claim transaction runs two queries: fail exhausted jobs, then claim a batch.
function mockClaim(jobs: ReturnType<typeof job>[], exhaustedIds: string[] = []) {
    queryRaw
        .mockResolvedValueOnce(exhaustedIds.map((id) => ({ id })))
        .mockResolvedValueOnce(jobs);
}

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const empty = {
    claimed: 0,
    completed: 0,
    retried: 0,
    failed: 0,
    lostLock: 0,
    released: 0,
    persistFailed: 0,
    failedJobIds: [],
};

const SELF = { cluster: "7400000000000000001", database: "saas_starter", databaseOid: "16384" };

const owned = (id: string) => ({ id, lockToken: `token-${id}`, status: "PROCESSING" });

beforeEach(() => {
    vi.clearAllMocks();
    queryRaw.mockReset();
    updateMany.mockReset().mockResolvedValue({ count: 1 });
    deleteStoredObject.mockReset().mockResolvedValue(undefined);
    listStoredObjects.mockReset().mockResolvedValue({ keys: [], lastModified: new Map() });
    createMany.mockReset().mockResolvedValue({ count: 0 });
    fileFindMany.mockReset().mockResolvedValue([]);
    jobFindMany.mockReset().mockResolvedValue([]);
    identityQuery.mockReset().mockResolvedValue([SELF]);
    readBucketOwner.mockReset().mockResolvedValue(JSON.stringify(SELF));
});

describe("processStorageCleanupBatch", () => {
    it("deletes with a deadline and records COMPLETED", async () => {
        mockClaim([job("job-1")]);

        const result = await processStorageCleanupBatch({ logger });

        expect(deleteStoredObject).toHaveBeenCalledWith("org-1/project-1/job-1", "saas-files", {
            abortSignal: expect.any(AbortSignal),
        });
        expect(updateMany).toHaveBeenCalledWith({
            where: { id: "job-1", status: { not: "COMPLETED" } },
            data: expect.objectContaining({ status: "COMPLETED", lockToken: null, lastError: null }),
        });
        expect(result).toEqual({ ...empty, claimed: 1, completed: 1 });
    });

    it("records a deletion that finished after the lock was lost, without double counting", async () => {
        mockClaim([job("job-1")]);
        updateMany.mockResolvedValueOnce({ count: 0 }); // already COMPLETED by another worker

        const result = await processStorageCleanupBatch({ logger });

        expect(result).toEqual({ ...empty, claimed: 1, lostLock: 1 });
    });

    it("schedules an owner-checked retry with exponential backoff when S3 fails", async () => {
        mockClaim([job("job-2", 3)]);
        deleteStoredObject.mockRejectedValueOnce(
            Object.assign(new Error("Storage temporarily unavailable"), { name: "SlowDown", $metadata: { httpStatusCode: 503 } })
        );
        const before = Date.now();

        const result = await processStorageCleanupBatch({ baseDelayMs: 1000, logger });

        const { where, data } = updateMany.mock.calls[0][0];
        expect(where).toEqual(owned("job-2"));
        expect(data).toMatchObject({
            status: "PENDING",
            lockToken: null,
            lastError: "SlowDown (status=503); details withheld", // identifiers only, never the raw message
        });
        expect(data.nextAttemptAt.getTime() - before).toBeGreaterThanOrEqual(4000); // 1000 * 2^2
        expect(result).toEqual({ ...empty, claimed: 1, retried: 1 });
    });

    it("caps backoff at one hour", async () => {
        mockClaim([job("job-2", 9)]);
        deleteStoredObject.mockRejectedValueOnce(new Error("down"));
        const before = Date.now();

        await processStorageCleanupBatch({ logger });

        const delay = updateMany.mock.calls[0][0].data.nextAttemptAt.getTime() - before;
        expect(delay).toBeGreaterThanOrEqual(60 * 60_000);
        expect(delay).toBeLessThan(60 * 60_000 + 1000);
    });

    it("marks FAILED and reports the id only after a real S3 error on the last attempt", async () => {
        mockClaim([job("job-3", 5)]);
        deleteStoredObject.mockRejectedValueOnce(
            Object.assign(new Error("Permanent storage failure"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } })
        );

        const result = await processStorageCleanupBatch({ maxAttempts: 5, logger });

        expect(updateMany.mock.calls[0][0]).toMatchObject({
            where: owned("job-3"),
            data: { status: "FAILED", lastError: "AccessDenied (status=403); details withheld" },
        });
        expect(result).toEqual({ ...empty, claimed: 1, failed: 1, failedJobIds: ["job-3"] });
    });

    it("discards a failure outcome when another worker owns the job", async () => {
        mockClaim([job("stale")]);
        deleteStoredObject.mockRejectedValueOnce(new Error("slow failure"));
        updateMany.mockResolvedValueOnce({ count: 0 });

        const result = await processStorageCleanupBatch({ logger });

        expect(result).toEqual({ ...empty, claimed: 1, lostLock: 1 });
    });

    it("treats a database error after a successful delete as unsaved, not as an S3 failure", async () => {
        mockClaim([job("job-1"), job("job-2")]);
        updateMany.mockRejectedValueOnce(new Error("connection reset"));

        const result = await processStorageCleanupBatch({ logger });

        // One completion write per job; no failure/retry write for job-1.
        expect(updateMany).toHaveBeenCalledTimes(2);
        expect(updateMany.mock.calls.every(([args]) => args.data.status === "COMPLETED")).toBe(true);
        expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({ jobId: "job-1", deleted: true }),
            expect.stringContaining("Could not save")
        );
        expect(result).toEqual({ ...empty, claimed: 2, completed: 1, persistFailed: 1 });
    });

    it("keeps going when saving an S3 failure also fails", async () => {
        mockClaim([job("job-1"), job("job-2")]);
        deleteStoredObject.mockRejectedValueOnce(new Error("s3 down"));
        updateMany.mockRejectedValueOnce(new Error("db down"));

        const result = await processStorageCleanupBatch({ logger });

        expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({ jobId: "job-1", deleted: false }),
            expect.any(String)
        );
        expect(result).toEqual({ ...empty, claimed: 2, completed: 1, persistFailed: 1 });
    });

    it("aborts a hung delete at deleteTimeoutMs and schedules a retry", async () => {
        mockClaim([job("hung")]);
        deleteStoredObject.mockImplementationOnce(
            (_key, _bucket, { abortSignal }) =>
                new Promise((_, reject) =>
                    abortSignal.addEventListener("abort", () => reject(abortSignal.reason))
                )
        );
        const started = Date.now();

        const result = await processStorageCleanupBatch({ deleteTimeoutMs: 50, logger });

        expect(Date.now() - started).toBeLessThan(2000);
        expect(updateMany.mock.calls[0][0].data.lastError).toMatch(/timed? ?out|aborted/i);
        expect(result).toEqual({ ...empty, claimed: 1, retried: 1 });
    });

    it("releases unprocessed claims when aborted between jobs", async () => {
        mockClaim([job("a"), job("b", 2), job("c")]);
        const controller = new AbortController();
        deleteStoredObject.mockImplementationOnce(async () => controller.abort());

        const result = await processStorageCleanupBatch({ signal: controller.signal, logger });

        expect(deleteStoredObject).toHaveBeenCalledTimes(1);
        expect(updateMany).toHaveBeenCalledWith({
            where: owned("b"),
            data: expect.objectContaining({ status: "PENDING", attempts: { decrement: 1 }, lockToken: null }),
        });
        expect(result).toEqual({ ...empty, claimed: 3, completed: 1, released: 2 });
    });

    it("returns a lease-recovered job to the lease-expired state on release, not to PENDING (D1)", async () => {
        mockClaim([job("a"), job("recovered", 6, { previousStatus: "PROCESSING" })]);
        const controller = new AbortController();
        deleteStoredObject.mockImplementationOnce(async () => controller.abort());

        const result = await processStorageCleanupBatch({ maxAttempts: 5, signal: controller.signal, logger });

        expect(updateMany).toHaveBeenLastCalledWith({
            where: owned("recovered"),
            data: expect.objectContaining({
                status: "PROCESSING",
                lockedAt: new Date(0),
                lockToken: null,
                attempts: { decrement: 1 },
            }),
        });
        expect(result).toMatchObject({ completed: 1, released: 1, failed: 0 });
    });

    it.each([
        ["another bucket", { bucket: "other-bucket" }, /bucket "other-bucket"/],
        ["another organization's key", { storageKey: "org-2/project-1/file" }, /outside/],
        ["another project's key", { storageKey: "org-1/project-2/file" }, /outside/],
        ["a key that only shares a prefix string", { storageKey: "org-1/project-10/file" }, /outside/],
        ["a missing organization id", { organizationId: "", storageKey: "/project-1/file" }, /outside/],
    ])("refuses to delete %s and fails the job without retry (R1)", async (_label, overrides, reason) => {
        mockClaim([job("bad", 1, overrides)]);

        const result = await processStorageCleanupBatch({ logger });

        expect(deleteStoredObject).not.toHaveBeenCalled();
        expect(updateMany).toHaveBeenCalledWith({
            where: owned("bad"),
            data: expect.objectContaining({ status: "FAILED", lockToken: null, lastError: expect.stringMatching(reason) }),
        });
        expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ jobId: "bad" }), expect.stringMatching(reason));
        expect(result).toEqual({ ...empty, claimed: 1, failed: 1, failedJobIds: ["bad"] });
    });

    it("still processes in-scope jobs in the same batch as a rejected one", async () => {
        mockClaim([job("bad", 1, { storageKey: "org-2/x/y" }), job("good")]);

        const result = await processStorageCleanupBatch({ logger });

        expect(deleteStoredObject).toHaveBeenCalledExactlyOnceWith("org-1/project-1/good", "saas-files", expect.anything());
        expect(result).toMatchObject({ failed: 1, completed: 1 });
    });

    it("reports jobs the claim step failed for exhausting attempts", async () => {
        mockClaim([], ["x", "y"]);

        const result = await processStorageCleanupBatch({ maxAttempts: 3, logger });

        // exhaust query gets maxAttempts and maxAttempts + LEASE_EXPIRY_ALLOWANCE
        expect(queryRaw.mock.calls[0]).toEqual(expect.arrayContaining([3, 6]));
        expect(deleteStoredObject).not.toHaveBeenCalled();
        expect(result).toEqual({ ...empty, failed: 2, failedJobIds: ["x", "y"] });
    });

    it.each([
        ["batchSize", { batchSize: 0 }],
        ["maxAttempts", { maxAttempts: 0 }],
        ["staleLockMs", { staleLockMs: -1 }],
        ["baseDelayMs", { baseDelayMs: Number.NaN }],
        ["deleteTimeoutMs", { deleteTimeoutMs: 1.5 }],
    ])("rejects an invalid %s before touching the database", async (name, options) => {
        await expect(processStorageCleanupBatch(options)).rejects.toThrow(
            `${name} must be a positive integer`
        );
        expect(queryRaw).not.toHaveBeenCalled();
    });

    it("rejects options whose lease could expire before the batch finishes", async () => {
        await expect(
            processStorageCleanupBatch({ batchSize: 10, deleteTimeoutMs: 30_000, staleLockMs: 300_000 })
        ).rejects.toThrow("staleLockMs must be at least batchSize * deleteTimeoutMs");
        expect(queryRaw).not.toHaveBeenCalled();
    });
});

describe("requeueFailedStorageCleanupJobs", () => {
    it("resets only FAILED jobs, optionally by id, with a fresh retry budget", async () => {
        updateMany.mockResolvedValue({ count: 2 });

        expect(await requeueFailedStorageCleanupJobs(["a", "b"])).toBe(2);
        expect(updateMany).toHaveBeenCalledWith({
            where: { status: "FAILED", id: { in: ["a", "b"] } },
            data: expect.objectContaining({ status: "PENDING", attempts: 0, lockToken: null }),
        });

        await requeueFailedStorageCleanupJobs();
        expect(updateMany.mock.calls[1][0].where).toEqual({ status: "FAILED" });
    });
});

describe("reconcileOrphanedObjects", () => {
    it("queues only upload-format keys that no File row points at", async () => {
        listStoredObjects.mockResolvedValueOnce({
            keys: [
                uploadKey(1), // live file
                uploadKey(2), // orphan
                `${ORG}/${PROJECT}/test-file`, // not an upload key
                "__lifecycle-probe__/x",
                `AAAAAAAA-1111-4111-8111-111111111111/${PROJECT}/${uploadKey(3).split("/")[2]}`, // not our (lowercase) format
            ],
        });
        fileFindMany.mockResolvedValueOnce([{ storageKey: uploadKey(1) }]);
        createMany.mockResolvedValueOnce({ count: 1 });
        updateMany.mockResolvedValueOnce({ count: 0 });

        const result = await reconcileOrphanedObjects();

        expect(fileFindMany).toHaveBeenCalledWith({
            where: { storageKey: { in: [uploadKey(1), uploadKey(2)] } },
            select: { storageKey: true },
        });
        expect(createMany).toHaveBeenCalledWith({
            data: [{ storageKey: uploadKey(2), organizationId: ORG, projectId: PROJECT, bucket: "saas-files" }],
            skipDuplicates: true,
        });
        expect(result).toEqual({ scanned: 5, ignored: 3, referenced: 1, queued: 1, requeued: 0, recovered: 0, unresolved: 0 });
    });

    it("reopens only COMPLETED jobs for objects that came back", async () => {
        listStoredObjects.mockResolvedValueOnce({ keys: [uploadKey(1)] });
        updateMany.mockResolvedValueOnce({ count: 1 });

        const result = await reconcileOrphanedObjects();

        expect(updateMany).toHaveBeenCalledWith({
            where: { storageKey: { in: [uploadKey(1)] }, status: "COMPLETED" },
            data: expect.objectContaining({ status: "PENDING", attempts: 0, lockToken: null, completedAt: null }),
        });
        expect(result).toMatchObject({ queued: 0, requeued: 1 });
    });

    it("follows pagination and stops between pages when aborted", async () => {
        const controller = new AbortController();
        listStoredObjects
            .mockResolvedValueOnce({ keys: [uploadKey(1)], nextToken: "page-2" })
            .mockImplementationOnce(async () => {
                controller.abort();
                return { keys: [uploadKey(2)], nextToken: "page-3" };
            });

        const result = await reconcileOrphanedObjects({ signal: controller.signal });

        expect(listStoredObjects.mock.calls.map(([token]) => token)).toEqual([undefined, "page-2"]);
        expect(result.scanned).toBe(2);
    });

    it("touches no database rows when nothing in the page is an upload key", async () => {
        listStoredObjects.mockResolvedValueOnce({ keys: ["other/thing"] });

        await reconcileOrphanedObjects();

        expect(fileFindMany).not.toHaveBeenCalled();
        expect(createMany).not.toHaveBeenCalled();
    });

    it.each([
        ["no owner marker", null, "has no owner marker"],
        ["another database's marker", JSON.stringify({ ...SELF, database: "saas_starter_worker_test", databaseOid: "16999" }), "claimed by a different database"],
        ["a restored copy (same name, new oid)", JSON.stringify({ ...SELF, databaseOid: "99999" }), "claimed by a different database"],
        ["another cluster", JSON.stringify({ ...SELF, cluster: "1" }), "claimed by a different database"],
        ["an unreadable marker", "{not json", "claimed by a different database"],
        ["an empty marker", "{}", "claimed by a different database"],
    ])("fails closed on %s: nothing is listed or queued", async (_case, marker, message) => {
        readBucketOwner.mockResolvedValueOnce(marker);

        await expect(reconcileOrphanedObjects()).rejects.toThrow(message);
        expect(listStoredObjects).not.toHaveBeenCalled();
        expect(createMany).not.toHaveBeenCalled();
        expect(updateMany).not.toHaveBeenCalled();
    });

    it("fails closed when the live database identity is incomplete", async () => {
        identityQuery.mockResolvedValueOnce([{ ...SELF, databaseOid: "" }]);

        await expect(reconcileOrphanedObjects()).rejects.toThrow('"databaseOid" is missing or empty');
        expect(listStoredObjects).not.toHaveBeenCalled();
    });

    it("fails closed when the ownership marker cannot be read", async () => {
        readBucketOwner.mockRejectedValueOnce(new Error("AccessDenied"));

        await expect(reconcileOrphanedObjects()).rejects.toThrow("AccessDenied");
        expect(listStoredObjects).not.toHaveBeenCalled();
    });

    it("reopens a FAILED job only when its object was written after the failure, beyond clock skew", async () => {
        const failedAt = new Date("2026-12-15T10:00:00Z");
        const after = (ms: number) => new Date(failedAt.getTime() + ms);
        const keys = [uploadKey(1), uploadKey(2), uploadKey(3), uploadKey(4), uploadKey(5)];
        listStoredObjects.mockResolvedValueOnce({
            keys,
            lastModified: new Map([
                [keys[0], after(RECREATION_CLOCK_SKEW_MS + 1)], // provably recreated
                [keys[1], after(-5_000)], // older than the failure: the delete itself failed
                [keys[2], after(RECREATION_CLOCK_SKEW_MS)], // within skew: not provable
                // keys[3]: no write time reported
                [keys[4], after(RECREATION_CLOCK_SKEW_MS + 1)], // but the job names another bucket
            ]),
        });
        jobFindMany.mockResolvedValueOnce(
            keys.map((storageKey, i) => ({
                id: `job-${i}`,
                storageKey,
                bucket: i === 4 ? "other-bucket" : "saas-files",
                updatedAt: failedAt,
                lastError: "delete kept failing",
            }))
        );

        const result = await reconcileOrphanedObjects();

        expect(result).toMatchObject({ recovered: 1, unresolved: 4 });
        expect(updateMany).toHaveBeenCalledTimes(2); // COMPLETED reopen + the one recovery
        expect(updateMany).toHaveBeenLastCalledWith({
            where: { id: "job-0", status: "FAILED", updatedAt: failedAt },
            data: expect.objectContaining({ status: "PENDING", attempts: 0, lockToken: null }),
        });
        expect(updateMany.mock.lastCall![0].data.lastError).toContain("Previous error: delete kept failing");
    });

    it("does not count a recovery that lost the race to an operator or worker", async () => {
        const failedAt = new Date("2026-12-15T10:00:00Z");
        listStoredObjects.mockResolvedValueOnce({
            keys: [uploadKey(1)],
            lastModified: new Map([[uploadKey(1), new Date(failedAt.getTime() + 3_600_000)]]),
        });
        jobFindMany.mockResolvedValueOnce([{ id: "job-0", storageKey: uploadKey(1), bucket: "saas-files", updatedAt: failedAt }]);
        updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 0 });

        expect(await reconcileOrphanedObjects()).toMatchObject({ recovered: 0, unresolved: 0 });
    });
});

describe("startStorageCleanupWorker", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        queryRaw.mockResolvedValue([]);
        expireAbandonedUploads.mockReset().mockResolvedValue(0);
    });

    it("expires abandoned uploads at start and once per reconcileIntervalMs, even for an unowned bucket", async () => {
        readBucketOwner.mockResolvedValue(null);
        const worker = startStorageCleanupWorker({ intervalMs: 1000, reconcileIntervalMs: 5000, logger });

        await vi.advanceTimersByTimeAsync(0);
        expect(expireAbandonedUploads).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(3000);
        expect(expireAbandonedUploads).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(3000);
        expect(expireAbandonedUploads).toHaveBeenCalledTimes(2);

        await worker.stop();
    });

    it("a failed expiry is logged, and reconciliation and the cleanup batch still run", async () => {
        expireAbandonedUploads.mockRejectedValueOnce(Object.assign(new Error("postgresql://admin:pw@db"), { code: "P1001" }));

        const worker = startStorageCleanupWorker({ intervalMs: 1000, logger });
        await vi.advanceTimersByTimeAsync(0);

        expect(logger.error).toHaveBeenCalledWith({ err: { name: "Error", code: "P1001" } }, "Expiring abandoned uploads failed");
        expect(listStoredObjects).toHaveBeenCalled();
        expect(queryRaw).toHaveBeenCalled();
        await worker.stop();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("never runs two batches at once, even when a batch outlasts the interval", async () => {
        let finishClaim!: (rows: unknown[]) => void;
        queryRaw
            .mockResolvedValueOnce([])
            .mockImplementationOnce(() => new Promise((resolve) => (finishClaim = resolve)));

        const worker = startStorageCleanupWorker({ intervalMs: 1000, logger });

        await vi.advanceTimersByTimeAsync(5000);
        expect(queryRaw).toHaveBeenCalledTimes(2);

        finishClaim([]);
        await vi.advanceTimersByTimeAsync(999);
        expect(queryRaw).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(queryRaw).toHaveBeenCalledTimes(4);

        await worker.stop();
    });

    it("stop() releases the rest of the in-flight batch and schedules nothing further", async () => {
        mockClaim([job("a"), job("b")]);
        let finishDelete!: () => void;
        deleteStoredObject.mockImplementationOnce(
            () => new Promise<void>((resolve) => (finishDelete = resolve))
        );

        const worker = startStorageCleanupWorker({ intervalMs: 1000, logger });
        await vi.advanceTimersByTimeAsync(0);

        let stopped = false;
        const stopping = worker.stop().then(() => (stopped = true));
        await vi.advanceTimersByTimeAsync(0);
        expect(stopped).toBe(false);

        finishDelete();
        await stopping;

        expect(deleteStoredObject).toHaveBeenCalledTimes(1);
        expect(updateMany).toHaveBeenLastCalledWith(
            expect.objectContaining({ where: owned("b"), data: expect.objectContaining({ status: "PENDING" }) })
        );
        const claimsBefore = queryRaw.mock.calls.length;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(queryRaw).toHaveBeenCalledTimes(claimsBefore);
    });

    it("logs permanently failed jobs at error level", async () => {
        mockClaim([], ["dead-job"]);

        const worker = startStorageCleanupWorker({ intervalMs: 1000, logger });
        await vi.advanceTimersByTimeAsync(0);

        expect(logger.error).toHaveBeenCalledWith(
            { failedJobIds: ["dead-job"] },
            expect.stringContaining("permanently FAILED")
        );
        await worker.stop();
    });

    it("logs a failed batch and keeps running", async () => {
        queryRaw.mockRejectedValueOnce(new Error("database unavailable"));

        const worker = startStorageCleanupWorker({ intervalMs: 1000, logger });
        await vi.advanceTimersByTimeAsync(0);
        expect(logger.error).toHaveBeenCalledWith(
            { err: { name: "Error" } }, // a sanitized summary, not the raw error
            "Storage cleanup batch failed"
        );

        await vi.advanceTimersByTimeAsync(1000);
        expect(queryRaw.mock.calls.length).toBeGreaterThanOrEqual(2);

        await worker.stop();
    });

    it("reconciles at start, then only once per reconcileIntervalMs", async () => {
        const worker = startStorageCleanupWorker({ intervalMs: 1000, reconcileIntervalMs: 5000, logger });

        await vi.advanceTimersByTimeAsync(0);
        expect(listStoredObjects).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(3000);
        expect(listStoredObjects).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(3000);
        expect(listStoredObjects).toHaveBeenCalledTimes(2);

        await worker.stop();
    });

    it("a failed reconciliation is logged and the cleanup batch still runs", async () => {
        listStoredObjects.mockRejectedValueOnce(new Error("list denied"));

        const worker = startStorageCleanupWorker({ intervalMs: 1000, logger });
        await vi.advanceTimersByTimeAsync(0);

        expect(logger.error).toHaveBeenCalledWith({ err: { name: "Error" } }, "Storage reconciliation failed");
        expect(queryRaw).toHaveBeenCalled();
        await worker.stop();
    });

    it("an unowned bucket blocks reconciliation every run, while queued cleanup jobs still run", async () => {
        readBucketOwner.mockResolvedValue(null);

        const worker = startStorageCleanupWorker({ intervalMs: 1000, reconcileIntervalMs: 2000, logger });
        await vi.advanceTimersByTimeAsync(2500);

        expect(logger.error).toHaveBeenCalledTimes(2);
        expect(logger.error).toHaveBeenCalledWith(
            { err: expect.objectContaining({ message: expect.stringContaining("has no owner marker") }) },
            "Storage reconciliation failed"
        );
        expect(listStoredObjects).not.toHaveBeenCalled();
        expect(queryRaw).toHaveBeenCalled(); // the cleanup batch
        await worker.stop();
    });

    it("raises an operator alert for orphans whose FAILED jobs cannot be recovered automatically", async () => {
        listStoredObjects.mockResolvedValueOnce({ keys: [uploadKey(1)], lastModified: new Map() });
        jobFindMany.mockResolvedValueOnce([
            { id: "job-0", storageKey: uploadKey(1), bucket: "saas-files", updatedAt: new Date() },
        ]);

        const worker = startStorageCleanupWorker({ intervalMs: 1000, logger });
        await vi.advanceTimersByTimeAsync(0);

        expect(logger.error).toHaveBeenCalledWith(
            { unresolved: 1 },
            expect.stringContaining("requeue-storage-cleanup-jobs")
        );
        await worker.stop();
    });

    it("rejects invalid settings at start instead of failing every tick", () => {
        expect(() => startStorageCleanupWorker({ intervalMs: Number.NaN })).toThrow(
            "intervalMs must be a positive integer"
        );
        expect(() => startStorageCleanupWorker({ deleteTimeoutMs: 60_000 })).toThrow(
            "staleLockMs must be at least"
        );
    });
});

describe("reconciliation storage deadlines", () => {
    // Like the AWS SDK: rejects with an AbortError (carrying request details) once aborted.
    const hangUntilAborted = (abortSignal: AbortSignal) =>
        new Promise<never>((_, reject) =>
            abortSignal.addEventListener("abort", () =>
                reject(Object.assign(new Error("Request aborted: GET http://silo.local:9000/saas-files?X-Amz-Signature=abc"), { name: "AbortError" }))
            )
        );
    // A client that ignores the abort signal entirely.
    const hangForever = () => new Promise<never>(() => {});

    beforeEach(() => {
        vi.useFakeTimers();
        queryRaw.mockResolvedValue([]);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    async function settle<T>(promise: Promise<T>, ms: number) {
        const outcome = promise.then((value) => ({ value }), (error) => ({ error }));
        await vi.advanceTimersByTimeAsync(ms);
        return outcome as Promise<{ value?: T; error?: any }>;
    }

    it("bounds the owner-marker read, aborts the request, and lists nothing", async () => {
        let requestSignal!: AbortSignal;
        readBucketOwner.mockImplementationOnce((_key: unknown, { abortSignal }: { abortSignal: AbortSignal }) => {
            requestSignal = abortSignal;
            return hangUntilAborted(abortSignal);
        });

        const { error } = await settle(reconcileOrphanedObjects({ requestTimeoutMs: 5000 }), 5000);

        expect(error).toBeInstanceOf(StorageRequestAbortedError);
        expect(error.message).toBe("Storage owner marker read timed out after 5000ms");
        expect(error.message).not.toContain("X-Amz-Signature"); // SDK error text is not passed on
        expect(requestSignal.aborted).toBe(true);
        expect(listStoredObjects).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0); // no deadline timer left behind
    });

    it("bounds each listing page, keeping work done on earlier pages", async () => {
        listStoredObjects
            .mockResolvedValueOnce({ keys: [uploadKey(1)], lastModified: new Map(), nextToken: "page-2" })
            .mockImplementationOnce((_token: unknown, _size: unknown, { abortSignal }: { abortSignal: AbortSignal }) =>
                hangUntilAborted(abortSignal)
            );
        createMany.mockResolvedValueOnce({ count: 1 });

        const { error } = await settle(reconcileOrphanedObjects({ requestTimeoutMs: 5000 }), 5000);

        expect(error).toBeInstanceOf(StorageRequestAbortedError);
        expect(error.message).toBe("Storage bucket listing timed out after 5000ms");
        expect(listStoredObjects).toHaveBeenNthCalledWith(2, "page-2", undefined, { abortSignal: expect.any(AbortSignal) });
        expect(createMany).toHaveBeenCalledTimes(1); // page 1's orphan stays queued
    });

    it("stays bounded even when the storage client ignores the abort signal", async () => {
        listStoredObjects.mockImplementationOnce(hangForever);

        const { error } = await settle(reconcileOrphanedObjects({ requestTimeoutMs: 5000 }), 5000);

        expect(error).toBeInstanceOf(StorageRequestAbortedError);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("does not time out early, and passes other storage errors through unchanged", async () => {
        const denied = Object.assign(new Error("Access Denied"), { name: "AccessDenied" });
        listStoredObjects.mockImplementationOnce(
            () => new Promise((_, reject) => setTimeout(() => reject(denied), 4999))
        );

        const { error } = await settle(reconcileOrphanedObjects({ requestTimeoutMs: 5000 }), 5000);

        expect(error).toBe(denied);
    });

    it("rejects an invalid request timeout before any storage call", async () => {
        await expect(reconcileOrphanedObjects({ requestTimeoutMs: 0 })).rejects.toThrow(
            "requestTimeoutMs must be a positive integer"
        );
        expect(readBucketOwner).not.toHaveBeenCalled();
    });

    it("the stop signal aborts an in-flight request immediately", async () => {
        const stop = new AbortController();
        listStoredObjects.mockImplementationOnce(hangForever);

        const run = reconcileOrphanedObjects({ signal: stop.signal, requestTimeoutMs: 60_000 }).catch((e) => e);
        await vi.advanceTimersByTimeAsync(10);
        stop.abort();
        const error = await run;

        expect(error).toBeInstanceOf(StorageRequestAbortedError);
        expect(error.message).toBe("Storage bucket listing aborted by shutdown");
    });

    it("a timed-out reconciliation is logged, the batch still runs, and the loop keeps going", async () => {
        listStoredObjects.mockImplementationOnce(hangForever);

        const worker = startStorageCleanupWorker({ intervalMs: 1000, reconcileIntervalMs: 60_000, logger });

        // While the listing hangs, nothing else starts: no batch, no second reconciliation.
        await vi.advanceTimersByTimeAsync(14_999);
        expect(queryRaw).not.toHaveBeenCalled();
        expect(listStoredObjects).toHaveBeenCalledTimes(1);

        // Default delete timeout (15 s) is the request deadline.
        await vi.advanceTimersByTimeAsync(1);
        expect(logger.error).toHaveBeenCalledWith(
            { err: expect.objectContaining({ message: "Storage bucket listing timed out after 15000ms" }) },
            "Storage reconciliation failed"
        );
        expect(queryRaw).toHaveBeenCalledTimes(2); // that tick's batch: exhaust + claim

        // Batches continue on schedule; reconciliation waits for its own interval.
        await vi.advanceTimersByTimeAsync(3000);
        expect(queryRaw.mock.calls.length).toBeGreaterThanOrEqual(6);
        expect(listStoredObjects).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(60_000);
        expect(listStoredObjects).toHaveBeenCalledTimes(2); // retried at the next interval

        await worker.stop();
    });

    it("stop() during a hung reconciliation returns promptly instead of waiting out the deadline", async () => {
        listStoredObjects.mockImplementationOnce(hangForever);
        const worker = startStorageCleanupWorker({ intervalMs: 1000, logger });
        await vi.advanceTimersByTimeAsync(10);

        let stopped = false;
        const stopping = worker.stop().then(() => (stopped = true));
        await vi.advanceTimersByTimeAsync(0);
        await stopping;

        expect(stopped).toBe(true);
        expect(logger.info).toHaveBeenCalledWith({}, "Storage reconciliation stopped by shutdown");
        expect(logger.error).not.toHaveBeenCalledWith(expect.anything(), "Storage reconciliation failed");
        expect(vi.getTimerCount()).toBe(0);
    });
});
