import { prisma } from "../db";
import { storageBucket } from "../storage/client";
import { describeSafeError, safeErrorSummary, SafeMessageError } from "../storage/safe-error";
import { BUCKET_OWNER_KEY, deleteStoredObject, listStoredObjects, readBucketOwner } from "../storage/service";
import { expireAbandonedUploads } from "../storage/upload-expiry";

interface ClaimedStorageCleanupJob {
    id: string;
    storageKey: string;
    bucket: string;
    organizationId: string;
    projectId: string;
    attempts: number;
    lockToken: string;
    // PROCESSING means the job was recovered from an expired lease.
    previousStatus: "PENDING" | "PROCESSING";
}

// Tenant code can insert cleanup jobs (RLS only checks organizationId), so the
// worker deletes nothing outside the configured bucket and the job's own
// organization/project prefix (keys are `${orgId}/${projectId}/${uuid}`).
function outOfScopeReason(job: ClaimedStorageCleanupJob): string | null {
    if (job.bucket !== storageBucket) {
        return `Rejected: bucket "${job.bucket}" is not the configured storage bucket`;
    }
    if (!job.organizationId || !job.projectId || !job.storageKey.startsWith(`${job.organizationId}/${job.projectId}/`)) {
        return "Rejected: storageKey is outside the job's organization/project prefix";
    }
    return null;
}

interface WorkerLogger {
    info(obj: object, msg: string): void;
    warn(obj: object, msg: string): void;
    error(obj: object, msg: string): void;
}

export interface StorageCleanupOptions {
    batchSize?: number;
    maxAttempts?: number;
    baseDelayMs?: number;
    staleLockMs?: number;
    // Deadline for one S3 delete, including the SDK's own retries.
    deleteTimeoutMs?: number;
    // Checked between jobs: once aborted, unprocessed claims are released.
    signal?: AbortSignal;
    logger?: WorkerLogger;
}

export interface StorageCleanupResult {
    claimed: number;
    completed: number;
    retried: number;
    failed: number;
    // Failure results discarded because another worker owns the job now,
    // or deletions that another worker had already recorded as completed.
    lostLock: number;
    // Claimed but returned to the queue untouched because of shutdown.
    released: number;
    // Outcome could not be saved; the job is retried after its lease expires.
    persistFailed: number;
    failedJobIds: string[];
}

export interface StorageCleanupWorkerOptions extends StorageCleanupOptions {
    intervalMs?: number;
    // How often to scan the bucket for orphaned objects (first scan runs at start).
    reconcileIntervalMs?: number;
}

export interface StorageCleanupWorker {
    stop(): Promise<void>;
}

const DEFAULT_BATCH_SIZE = 10;
// 30s doubling to a 1h cap over 10 attempts rides out roughly 3h of storage outage.
const DEFAULT_MAX_ATTEMPTS = 10;
const DEFAULT_BASE_DELAY_MS = 30_000;
const DEFAULT_STALE_LOCK_MS = 5 * 60_000;
const DEFAULT_DELETE_TIMEOUT_MS = 15_000;
const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_RECONCILE_INTERVAL_MS = 60 * 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
// Lease headroom for the batch's database writes on top of its S3 deadlines.
const LEASE_MARGIN_MS = 30_000;
// Extra claims for jobs whose lease expired (worker crash or unsaved outcome).
// Those attempts may have deleted the object, so they must not end in FAILED
// until a real S3 error is seen or the lease keeps expiring.
export const LEASE_EXPIRY_ALLOWANCE = 3;

function assertPositiveInteger(name: string, value: number): void {
    if (!Number.isInteger(value) || value < 1) {
        throw new Error(`${name} must be a positive integer`);
    }
}

function resolveOptions(options: StorageCleanupOptions) {
    const resolved = {
        batchSize: options.batchSize ?? DEFAULT_BATCH_SIZE,
        maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        baseDelayMs: options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
        staleLockMs: options.staleLockMs ?? DEFAULT_STALE_LOCK_MS,
        deleteTimeoutMs: options.deleteTimeoutMs ?? DEFAULT_DELETE_TIMEOUT_MS,
    };

    for (const [name, value] of Object.entries(resolved)) {
        assertPositiveInteger(name, value);
    }

    // Jobs are processed one after another under leases taken at claim time,
    // so the last job of a batch must still be leased when its turn comes.
    if (resolved.batchSize * resolved.deleteTimeoutMs + LEASE_MARGIN_MS > resolved.staleLockMs) {
        throw new Error(
            `staleLockMs must be at least batchSize * deleteTimeoutMs + ${LEASE_MARGIN_MS}`
        );
    }

    return resolved;
}

async function claimStorageCleanupJobs(
    batchSize: number,
    maxAttempts: number,
    staleLockMs: number
): Promise<{ jobs: ClaimedStorageCleanupJob[]; failedJobIds: string[] }> {
    const leaseExpiryLimit = maxAttempts + LEASE_EXPIRY_ALLOWANCE;

    return prisma.$transaction(async (tx) => {
        // PENDING with no attempts left only happens if maxAttempts was lowered.
        const exhausted = await tx.$queryRaw<{ id: string }[]>`
            WITH exhausted AS (
                SELECT "id"
                FROM "StorageCleanupJob"
                WHERE (
                    "status" = 'PENDING'::"StorageCleanupStatus"
                    AND "nextAttemptAt" <= NOW()
                    AND "attempts" >= ${maxAttempts}::int
                )
                OR (
                    "status" = 'PROCESSING'::"StorageCleanupStatus"
                    AND "lockedAt" <= NOW() - (${staleLockMs}::int * INTERVAL '1 millisecond')
                    AND "attempts" >= ${leaseExpiryLimit}::int
                )
                FOR UPDATE SKIP LOCKED
            )
            UPDATE "StorageCleanupJob" AS job
            SET
                "status" = 'FAILED'::"StorageCleanupStatus",
                "lastError" = CASE
                    WHEN job."status" = 'PROCESSING'::"StorageCleanupStatus"
                        THEN 'Lease expired on repeated attempts; deletion outcome unknown'
                    ELSE job."lastError"
                END,
                "lockedAt" = NULL,
                "lockToken" = NULL,
                "updatedAt" = NOW()
            FROM exhausted
            WHERE job."id" = exhausted."id"
            RETURNING job."id"
        `;

        // Each claimed row gets its own token; failure outcomes are only saved by its holder.
        const jobs = await tx.$queryRaw<ClaimedStorageCleanupJob[]>`
            WITH candidates AS (
                SELECT "id", "status"::text AS "previousStatus"
                FROM "StorageCleanupJob"
                WHERE (
                    "status" = 'PENDING'::"StorageCleanupStatus"
                    AND "nextAttemptAt" <= NOW()
                    AND "attempts" < ${maxAttempts}::int
                )
                OR (
                    "status" = 'PROCESSING'::"StorageCleanupStatus"
                    AND "lockedAt" <= NOW() - (${staleLockMs}::int * INTERVAL '1 millisecond')
                    AND "attempts" < ${leaseExpiryLimit}::int
                )
                ORDER BY "nextAttemptAt" ASC, "createdAt" ASC
                LIMIT ${batchSize}::int
                FOR UPDATE SKIP LOCKED
            )
            UPDATE "StorageCleanupJob" AS job
            SET
                "status" = 'PROCESSING'::"StorageCleanupStatus",
                "lockedAt" = NOW(),
                "lockToken" = gen_random_uuid()::text,
                "attempts" = job."attempts" + 1,
                "updatedAt" = NOW()
            FROM candidates
            WHERE job."id" = candidates."id"
            RETURNING
                job."id",
                job."storageKey",
                job."bucket",
                job."organizationId",
                job."projectId",
                job."attempts",
                job."lockToken",
                candidates."previousStatus"
        `;

        return { jobs, failedJobIds: exhausted.map(({ id }) => id) };
    });
}


async function releaseJobs(
    jobs: ClaimedStorageCleanupJob[],
    logger: WorkerLogger
): Promise<number> {
    let released = 0;

    for (const job of jobs) {
        try {
            // Restore the job to its pre-claim state, minus the attempt the claim
            // counted but never made. A job recovered from an expired lease goes back
            // to "lease expired" (PROCESSING, epoch lock): as PENDING it could sit at
            // maxAttempts and be failed without the final attempt it was granted.
            const recovered = job.previousStatus === "PROCESSING";
            const { count } = await prisma.storageCleanupJob.updateMany({
                where: { id: job.id, lockToken: job.lockToken, status: "PROCESSING" },
                data: {
                    status: recovered ? "PROCESSING" : "PENDING",
                    attempts: { decrement: 1 },
                    nextAttemptAt: new Date(),
                    lockedAt: recovered ? new Date(0) : null,
                    lockToken: null,
                },
            });
            released += count;
        } catch (error) {
            // Left PROCESSING; it is reclaimed once its lease expires.
            logger.error({ err: safeErrorSummary(error), jobId: job.id }, "Could not release storage cleanup job");
        }
    }

    return released;
}

export async function processStorageCleanupBatch(
    options: StorageCleanupOptions = {}
): Promise<StorageCleanupResult> {
    const { batchSize, maxAttempts, baseDelayMs, staleLockMs, deleteTimeoutMs } =
        resolveOptions(options);
    const { signal, logger = console } = options;

    const { jobs, failedJobIds } = await claimStorageCleanupJobs(
        batchSize,
        maxAttempts,
        staleLockMs
    );

    const result: StorageCleanupResult = {
        claimed: jobs.length,
        completed: 0,
        retried: 0,
        failed: failedJobIds.length,
        lostLock: 0,
        released: 0,
        persistFailed: 0,
        failedJobIds: [...failedJobIds],
    };

    for (const [index, job] of jobs.entries()) {
        if (signal?.aborted) {
            result.released = await releaseJobs(jobs.slice(index), logger);
            break;
        }

        const rejection = outOfScopeReason(job);
        if (rejection) {
            logger.error(
                { jobId: job.id, organizationId: job.organizationId, bucket: job.bucket, storageKey: job.storageKey },
                rejection
            );
            try {
                // Terminal on purpose: retrying cannot make the job safe to run.
                const { count } = await prisma.storageCleanupJob.updateMany({
                    where: { id: job.id, lockToken: job.lockToken, status: "PROCESSING" },
                    data: { status: "FAILED", lockedAt: null, lockToken: null, lastError: rejection },
                });
                if (count === 0) {
                    result.lostLock++;
                } else {
                    result.failed++;
                    result.failedJobIds.push(job.id);
                }
            } catch (error) {
                // Stays PROCESSING; it is rejected again once its lease expires.
                result.persistFailed++;
                logger.error({ err: safeErrorSummary(error), jobId: job.id }, "Could not save storage cleanup rejection");
            }
            continue;
        }

        let deleted = false;
        let deleteError: unknown;

        try {
            await deleteStoredObject(job.storageKey, job.bucket, {
                abortSignal: AbortSignal.timeout(deleteTimeoutMs),
            });
            deleted = true;
        } catch (error) {
            deleteError = error;
        }

        try {
            if (deleted) {
                // A successful delete is final whoever holds the lock: the object is
                // gone, so record COMPLETED unless someone already did. This also
                // corrects a job that was failed while this delete was in flight.
                const { count } = await prisma.storageCleanupJob.updateMany({
                    where: { id: job.id, status: { not: "COMPLETED" } },
                    data: {
                        status: "COMPLETED",
                        completedAt: new Date(),
                        lockedAt: null,
                        lockToken: null,
                        lastError: null,
                    },
                });

                if (count === 0) {
                    result.lostLock++;
                } else {
                    result.completed++;
                }
                continue;
            }

            const terminalFailure = job.attempts >= maxAttempts;
            const backoffMs = Math.min(
                baseDelayMs * 2 ** (job.attempts - 1),
                MAX_BACKOFF_MS
            );

            // A failure must not overwrite a job another worker has taken over.
            const { count } = await prisma.storageCleanupJob.updateMany({
                where: { id: job.id, lockToken: job.lockToken, status: "PROCESSING" },
                data: {
                    status: terminalFailure ? "FAILED" : "PENDING",
                    nextAttemptAt: new Date(Date.now() + backoffMs),
                    lockedAt: null,
                    lockToken: null,
                    lastError: describeSafeError(deleteError),
                },
            });

            if (count === 0) {
                result.lostLock++;
            } else if (terminalFailure) {
                result.failed++;
                result.failedJobIds.push(job.id);
            } else {
                result.retried++;
            }
        } catch (error) {
            // The job stays PROCESSING and is reclaimed after its lease; deletes are
            // idempotent, so repeating one is safe.
            result.persistFailed++;
            logger.error(
                { err: safeErrorSummary(error), jobId: job.id, deleted },
                "Could not save storage cleanup outcome; job will be retried after its lease expires"
            );
        }
    }

    return result;
}

// Returns FAILED jobs to the queue with a fresh retry budget. lastError is kept.
export async function requeueFailedStorageCleanupJobs(jobIds?: string[]): Promise<number> {
    const { count } = await prisma.storageCleanupJob.updateMany({
        where: { status: "FAILED", ...(jobIds ? { id: { in: jobIds } } : {}) },
        data: {
            status: "PENDING",
            attempts: 0,
            nextAttemptAt: new Date(),
            lockedAt: null,
            lockToken: null,
        },
    });

    return count;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// Upload keys are `${organizationId}/${projectId}/${randomUUID()}`. Anything else in
// the bucket is not ours to judge and is never touched.
const UPLOAD_KEY = new RegExp(`^(${UUID})/(${UUID})/${UUID}$`);

export interface ReconcileResult {
    scanned: number;
    // Keys not in the upload format; left alone.
    ignored: number;
    // Keys a File row still points at; left alone.
    referenced: number;
    // Orphans given a new cleanup job.
    queued: number;
    // Orphans whose earlier cleanup had COMPLETED: the object came back (late PUT).
    requeued: number;
    // FAILED jobs reopened because their object was provably written after the failure.
    recovered: number;
    // FAILED jobs whose object still exists with no proof of recreation: the delete
    // itself is what failed, so retrying blindly could loop. Needs an operator.
    unresolved: number;
}

// Storage and database clocks may disagree. Recreation counts as proven only when
// the object was written this long after the job failed; anything closer is left
// to an operator rather than risk retrying a delete that genuinely fails.
export const RECREATION_CLOCK_SKEW_MS = 60_000;

// An upload URL's expiry is only checked when a PUT starts, so a slow PUT can land
// after any fixed cleanup delay. This finds such objects: an upload-format object
// with no File row is garbage, because a key is only ever issued after its row has
// committed and keys are never reused. So the row check cannot race a new upload,
// and an in-progress PUT is not listed until it completes. Orphans are only queued
// as jobs, so deletion still goes through the worker's scope check and lease.
export interface DatabaseIdentity {
    cluster: string; // pg_control_system().system_identifier: differs per Postgres cluster
    database: string;
    databaseOid: string; // differs per database, including a restore of the same name
}

export class IncompleteIdentityError extends SafeMessageError {}

export async function databaseIdentity(client: Pick<typeof prisma, "$queryRaw"> = prisma): Promise<DatabaseIdentity> {
    const [identity] = await client.$queryRaw<DatabaseIdentity[]>`
        SELECT
            (SELECT system_identifier::text FROM pg_control_system()) AS "cluster",
            current_database() AS "database",
            (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS "databaseOid"
    `;
    for (const field of ["cluster", "database", "databaseOid"] as const) {
        if (typeof identity?.[field] !== "string" || identity[field].trim() === "") {
            throw new IncompleteIdentityError(`Database identity is incomplete: "${field}" is missing or empty`);
        }
    }
    return identity;
}

// The marker as stored, or null when it is not a JSON object.
export function parseOwnerMarker(raw: string): Partial<DatabaseIdentity> | null {
    try {
        const owner: unknown = JSON.parse(raw);
        return owner !== null && typeof owner === "object" && !Array.isArray(owner) ? (owner as Partial<DatabaseIdentity>) : null;
    } catch {
        return null;
    }
}

// The one ownership comparison: every identity field must match.
export function isOwnedBy(owner: Partial<DatabaseIdentity> | null, self: DatabaseIdentity): boolean {
    return owner?.cluster === self.cluster && owner?.database === self.database && owner?.databaseOid === self.databaseOid;
}

// The reconciler deletes what this database has no row for, so pointed at a bucket
// another database also uses (dev vs test, staging vs prod) it would queue that
// database's live files. Fail closed unless the bucket's owner marker names this
// exact database; only scripts/claim-storage-bucket.ts writes the marker.
// A reconciliation storage request that hit its deadline or was stopped by
// shutdown. Its message is ours; the SDK's abort error is not kept.
export class StorageRequestAbortedError extends SafeMessageError {}

// Runs one storage request under a deadline and the worker's stop signal. The
// request gets the abort signal (as deletes do), and the race guarantees this
// returns within the bound even if a client ignores it.
async function withStorageDeadline<T>(
    what: string,
    timeoutMs: number,
    stop: AbortSignal | undefined,
    run: (abortSignal: AbortSignal) => Promise<T>
): Promise<T> {
    const controller = new AbortController();
    let abortError: StorageRequestAbortedError | undefined;
    let rejectAborted!: (error: StorageRequestAbortedError) => void;
    const abortedPromise = new Promise<never>((_, reject) => (rejectAborted = reject));
    const abort = (reason: string) => {
        if (abortError) return;
        abortError = new StorageRequestAbortedError(`Storage ${what} ${reason}`);
        rejectAborted(abortError);
        controller.abort(); // the request's own rejection is replaced below
    };
    const timer = setTimeout(() => abort(`timed out after ${timeoutMs}ms`), timeoutMs);
    const onStop = () => abort("aborted by shutdown");
    if (stop?.aborted) onStop();
    else stop?.addEventListener("abort", onStop, { once: true });
    try {
        return await Promise.race([run(controller.signal), abortedPromise]);
    } catch (error) {
        // After an abort, never surface the client's error: it can carry request URLs.
        throw abortError ?? error;
    } finally {
        clearTimeout(timer);
        stop?.removeEventListener("abort", onStop);
    }
}

export async function verifyBucketOwnership(
    options: { signal?: AbortSignal; requestTimeoutMs?: number } = {}
): Promise<void> {
    const raw = await withStorageDeadline(
        "owner marker read",
        options.requestTimeoutMs ?? DEFAULT_DELETE_TIMEOUT_MS,
        options.signal,
        (abortSignal) => readBucketOwner(undefined, { abortSignal })
    );
    if (raw === null) {
        throw new SafeMessageError(
            `Bucket "${storageBucket}" has no owner marker (${BUCKET_OWNER_KEY}); reconciliation stays off until ` +
                "scripts/claim-storage-bucket.ts is run against the one database that owns this bucket"
        );
    }
    if (!isOwnedBy(parseOwnerMarker(raw), await databaseIdentity())) {
        throw new SafeMessageError(
            `Bucket "${storageBucket}" is claimed by a different database (or its owner marker is unreadable); refusing to reconcile`
        );
    }
}

export async function reconcileOrphanedObjects(
    // requestTimeoutMs bounds each storage request; defaults to the delete timeout.
    options: { signal?: AbortSignal; pageSize?: number; requestTimeoutMs?: number } = {}
): Promise<ReconcileResult> {
    const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_DELETE_TIMEOUT_MS;
    assertPositiveInteger("requestTimeoutMs", requestTimeoutMs);
    await verifyBucketOwnership({ signal: options.signal, requestTimeoutMs });
    const result: ReconcileResult = {
        scanned: 0, ignored: 0, referenced: 0, queued: 0, requeued: 0, recovered: 0, unresolved: 0,
    };
    let token: string | undefined;

    do {
        if (options.signal?.aborted) break;

        const pageToken = token;
        const page = await withStorageDeadline("bucket listing", requestTimeoutMs, options.signal, (abortSignal) =>
            listStoredObjects(pageToken, options.pageSize, { abortSignal })
        );
        token = page.nextToken;
        result.scanned += page.keys.length;

        const candidates = page.keys.flatMap((key) => {
            const match = UPLOAD_KEY.exec(key);
            return match ? [{ storageKey: key, organizationId: match[1], projectId: match[2] }] : [];
        });
        result.ignored += page.keys.length - candidates.length;
        if (candidates.length === 0) continue;

        const rows = await prisma.file.findMany({
            where: { storageKey: { in: candidates.map((c) => c.storageKey) } },
            select: { storageKey: true },
        });
        const live = new Set(rows.map((r) => r.storageKey));
        const orphans = candidates.filter((c) => !live.has(c.storageKey));
        result.referenced += candidates.length - orphans.length;
        if (orphans.length === 0) continue;

        const orphanKeys = orphans.map((o) => o.storageKey);
        // Existing PENDING/PROCESSING jobs (e.g. deferred by a deletion) are kept as is.
        const created = await prisma.storageCleanupJob.createMany({
            data: orphans.map((o) => ({ ...o, bucket: storageBucket })),
            skipDuplicates: true,
        });
        const reopened = await prisma.storageCleanupJob.updateMany({
            where: { storageKey: { in: orphanKeys }, status: "COMPLETED" },
            data: {
                status: "PENDING",
                attempts: 0,
                nextAttemptAt: new Date(),
                lockedAt: null,
                lockToken: null,
                completedAt: null,
                lastError: "Object reappeared after cleanup (late upload)",
            },
        });
        result.queued += created.count;
        result.requeued += reopened.count;

        const failed = await prisma.storageCleanupJob.findMany({
            where: { storageKey: { in: orphanKeys }, status: "FAILED" },
            select: { id: true, storageKey: true, bucket: true, updatedAt: true, lastError: true },
        });
        for (const job of failed) {
            const writtenAt = page.lastModified.get(job.storageKey);
            const recreated =
                job.bucket === storageBucket &&
                writtenAt !== undefined &&
                writtenAt.getTime() > job.updatedAt.getTime() + RECREATION_CLOCK_SKEW_MS;
            if (!recreated) {
                result.unresolved++;
                continue;
            }
            // Matching updatedAt skips a job an operator or worker changed meanwhile.
            const reset = await prisma.storageCleanupJob.updateMany({
                where: { id: job.id, status: "FAILED", updatedAt: job.updatedAt },
                data: {
                    status: "PENDING",
                    attempts: 0,
                    nextAttemptAt: new Date(),
                    lockedAt: null,
                    lockToken: null,
                    // Keep the original failure for diagnosis.
                    lastError: `Object recreated at ${writtenAt.toISOString()} after cleanup failed (late upload). Previous error: ${job.lastError ?? "none"}`,
                },
            });
            result.recovered += reset.count;
        }
    } while (token);

    return result;
}

type RawQueryClient = Pick<typeof prisma, "$queryRaw">;

// StorageCleanupJob has FORCE ROW LEVEL SECURITY and no SELECT/UPDATE policy, so a
// role without superuser or BYPASSRLS would see no jobs and the worker would idle
// silently. Fail loudly instead, and report the FAILED backlog.
export async function verifyStorageCleanupAccess(
    client: RawQueryClient = prisma
): Promise<{ failedJobs: number }> {
    const [role] = await client.$queryRaw<{ name: string; bypassesRls: boolean }[]>`
        SELECT current_user AS "name", (rolsuper OR rolbypassrls) AS "bypassesRls"
        FROM pg_roles
        WHERE rolname = current_user
    `;

    if (!role?.bypassesRls) {
        throw new Error(
            `Database role "${role?.name}" is subject to row-level security on StorageCleanupJob; ` +
                "the storage cleanup worker needs a superuser or BYPASSRLS role"
        );
    }

    const [{ failedJobs }] = await client.$queryRaw<{ failedJobs: number }[]>`
        SELECT COUNT(*)::int AS "failedJobs"
        FROM "StorageCleanupJob"
        WHERE "status" = 'FAILED'::"StorageCleanupStatus"
    `;

    return { failedJobs };
}

// Runs batches back to back with intervalMs between them; the next batch is only
// scheduled after the previous one settles, so batches never overlap in-process.
// Cross-process safety comes from SKIP LOCKED claiming and lock tokens.
export function startStorageCleanupWorker(
    options: StorageCleanupWorkerOptions = {}
): StorageCleanupWorker {
    const {
        intervalMs = DEFAULT_INTERVAL_MS,
        reconcileIntervalMs = DEFAULT_RECONCILE_INTERVAL_MS,
        logger = console,
        ...batchOptions
    } = options;
    assertPositiveInteger("intervalMs", intervalMs);
    assertPositiveInteger("reconcileIntervalMs", reconcileIntervalMs);
    const { deleteTimeoutMs } = resolveOptions(batchOptions);

    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let running: Promise<void> | undefined;
    let nextReconcileAt = Date.now();

    // Reconciliation shares the loop, so it never overlaps a batch either.
    const reconcileIfDue = async () => {
        if (Date.now() < nextReconcileAt) return;
        nextReconcileAt = Date.now() + reconcileIntervalMs;
        // Driven by File rows, not the bucket listing, so bucket ownership does not gate it.
        try {
            const expired = await expireAbandonedUploads({ signal: controller.signal });
            if (expired > 0) {
                logger.warn({ expired }, "Expired abandoned uploads; their objects are queued for cleanup");
            }
        } catch (error) {
            logger.error({ err: safeErrorSummary(error) }, "Expiring abandoned uploads failed");
        }
        try {
            const result = await reconcileOrphanedObjects({ signal: controller.signal, requestTimeoutMs: deleteTimeoutMs });
            if (result.queued > 0 || result.requeued > 0 || result.recovered > 0) {
                logger.warn({ result }, "Storage reconciliation queued orphaned objects for cleanup");
            }
            if (result.unresolved > 0) {
                logger.error(
                    { unresolved: result.unresolved },
                    "Orphaned objects have FAILED cleanup jobs; investigate, then run scripts/requeue-storage-cleanup-jobs.ts"
                );
            }
        } catch (error) {
            // Shutdown cutting a run short is expected; anything else (including a
            // timeout) is an error. Either way the loop goes on to the batch, and
            // reconciliation is retried at the next interval.
            if (controller.signal.aborted && error instanceof StorageRequestAbortedError) {
                logger.info({}, "Storage reconciliation stopped by shutdown");
            } else {
                logger.error({ err: safeErrorSummary(error) }, "Storage reconciliation failed");
            }
        }
    };

    const tick = () => {
        timer = undefined;
        running = reconcileIfDue()
            .then(() => processStorageCleanupBatch({ ...batchOptions, logger, signal: controller.signal }))
            .then((result) => {
                if (result.failedJobIds.length > 0) {
                    logger.error(
                        { failedJobIds: result.failedJobIds },
                        "Storage cleanup jobs permanently FAILED; check lastError, then requeue with requeueFailedStorageCleanupJobs"
                    );
                }

                if (result.lostLock > 0 || result.persistFailed > 0) {
                    logger.warn({ result }, "Storage cleanup batch finished with lost locks or unsaved outcomes");
                } else if (result.claimed > 0) {
                    logger.info({ result }, "Storage cleanup batch processed");
                }
            })
            .catch((error) => {
                logger.error({ err: safeErrorSummary(error) }, "Storage cleanup batch failed");
            })
            .finally(() => {
                running = undefined;
                if (!controller.signal.aborted) {
                    timer = setTimeout(tick, intervalMs);
                }
            });
    };

    timer = setTimeout(tick, 0);

    return {
        // Finishes at most the job in progress (bounded by deleteTimeoutMs) and
        // releases the rest of the batch back to the queue.
        async stop() {
            controller.abort();
            clearTimeout(timer);
            timer = undefined;
            await running;
        },
    };
}
