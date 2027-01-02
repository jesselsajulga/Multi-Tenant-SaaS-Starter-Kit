import "dotenv/config";
import Fastify from "fastify";
import { aiEnabledForSite, assertAiConfigured } from "./ai/access";
import { assertLimitedLogins, disconnectDatabases } from "./db";
import { createShutdownHandler } from "./shutdown";
import { safeErrorSummary, SafeMessageError } from "./storage/safe-error";
import { startDocumentWorker } from "./workers/document-index.worker";

// Indexes documents for search, apart from the API so that parsing never slows requests.
const logger = Fastify({ logger: true }).log; // the API's log format; no server is started
let worker: ReturnType<typeof startDocumentWorker> | undefined;

const shutdown = createShutdownHandler({
  // Longer than the save step, which is not interrupted.
  timeoutMs: 70_000,
  logger,
  steps: [() => worker?.stop(), () => disconnectDatabases()],
});
process.on("SIGTERM", () => shutdown.handle("SIGTERM"));
process.on("SIGINT", () => shutdown.handle("SIGINT"));

async function start() {
  try {
    if (!aiEnabledForSite()) throw new SafeMessageError("AI_ENABLED is not true; the document worker has nothing to do");
    assertAiConfigured();
    await assertLimitedLogins();
    if (shutdown.isShuttingDown()) return;
    worker = startDocumentWorker({ logger });
    logger.info("Document worker started");
  } catch (error) {
    logger.error({ err: safeErrorSummary(error) }, "Document worker could not start");
    await disconnectDatabases();
    process.exit(1);
  }
}
start();
