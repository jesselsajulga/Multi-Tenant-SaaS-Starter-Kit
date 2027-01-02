import "dotenv/config";
import { buildApp } from "./app";
import { assertLimitedLogins, disconnectDatabases } from "./db";
import { createShutdownHandler } from "./shutdown";
import { ensureStorageBucket } from "./storage/client";
import { assertEmailConfigured } from "./email/transport";
import { assertAiConfigured } from "./ai/access";
import { safeErrorSummary, safeStackFrames } from "./storage/safe-error";
import {
  startStorageCleanupWorker,
  verifyStorageCleanupAccess,
  type StorageCleanupWorker,
} from "./workers/storage-cleanup.worker";

// Must exceed the worker's per-delete deadline (15s) plus its database writes.
const SHUTDOWN_TIMEOUT_MS = 30_000;

const app = buildApp();
let cleanupWorker: StorageCleanupWorker | undefined;

const shutdown = createShutdownHandler({
  timeoutMs: SHUTDOWN_TIMEOUT_MS,
  logger: app.log,
  steps: [
    // Stop claiming jobs and let the in-flight job settle before closing the DB pool.
    () => cleanupWorker?.stop(),
    () => app.close(),
    () => disconnectDatabases(),
  ],
});

const start = async () => {
  try {
    assertEmailConfigured();
    assertAiConfigured();
    await assertLimitedLogins();
    await ensureStorageBucket();

    await app.listen({
      host: "0.0.0.0",
      port: Number(process.env.PORT) || 4000,
    });

    // Opt-in: deletes stored objects, so it must be enabled explicitly per environment.
    if (process.env.STORAGE_CLEANUP_WORKER_ENABLED === "true") {
      const interval = process.env.STORAGE_CLEANUP_INTERVAL_MS;
      const { failedJobs } = await verifyStorageCleanupAccess();
      if (failedJobs > 0) {
        app.log.warn({ failedJobs }, "Storage cleanup has FAILED jobs awaiting review");
      }

      // A signal may have arrived during the awaits above.
      if (!shutdown.isShuttingDown()) {
        cleanupWorker = startStorageCleanupWorker({
          intervalMs: interval ? Number(interval) : undefined,
          logger: app.log,
        });
        app.log.info("Storage cleanup worker started");
      }
    }
  } catch (error) {
    // Bucket, database and worker checks fail with SDK/driver errors; see storage/safe-error.ts.
    app.log.error({ err: safeErrorSummary(error), frames: safeStackFrames(error) }, "Startup failed");
    await disconnectDatabases();
    process.exit(1);
  }
};

process.on("SIGTERM", () => shutdown.handle("SIGTERM"));
process.on("SIGINT", () => shutdown.handle("SIGINT"));

start();
