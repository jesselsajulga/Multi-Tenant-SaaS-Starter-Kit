import { randomUUID } from "node:crypto";
import { chunkSections, type Chunk } from "../ai/chunk";
import { DocumentError, documentKind, extractSections, SUPPORTED_EXTENSIONS } from "../ai/extract";
import { embed, EMBEDDING_MODEL, EmbeddingError } from "../ai/voyage";
import { getTenantPrisma, prisma, tenantDb } from "../db";
import { Prisma } from "../generated/prisma/client";
import { safeErrorSummary } from "../storage/safe-error";
import { ObjectTooLargeError, readStoredObject } from "../storage/service";

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_CHUNKS = 2000;
const EMBED_BATCH = 64;
const INSERT_BATCH = 50;
const MAX_ATTEMPTS = 5;
const RETRY_MINUTES = [1, 5, 15, 60];

const DOWNLOAD_TIMEOUT_MS = 30_000;
const EMBED_TIMEOUT_MS = 30_000;
const SAVE_TIMEOUT_MS = 60_000;
// After this another worker may take the job. Must stay above the longest run: download 30 s +
// extraction 60 s + 32 batches (MAX_CHUNKS / EMBED_BATCH) x 30 s + save 60 s = 18.5 minutes.
const LOCK_MINUTES = 20;

interface WorkerLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

interface WorkerDeps {
  embed?: typeof embed;
  read?: typeof readStoredObject;
  extract?: typeof extractSections;
  logger?: WorkerLogger;
  signal?: AbortSignal;
}

interface ClaimedDocument {
  fileId: string;
  organizationId: string;
  originalName: string;
  size: bigint;
  storageKey: string;
  attempts: number;
  lockToken: string;
}

// New uploads, files from before approval and newly approved organizations all arrive here.
export async function enqueueMissingDocuments(): Promise<number> {
  const supported = `(${SUPPORTED_EXTENSIONS.map((extension) => `\\${extension}`).join("|")})$`;
  return prisma.$executeRaw`
    INSERT INTO "DocumentIndex" ("fileId", "organizationId")
    SELECT f."id", f."organizationId"
    FROM "File" f
    JOIN "AiAccess" a ON a."organizationId" = f."organizationId" AND a."enabled"
    WHERE f."status" = 'READY'
      AND f."originalName" ~* ${supported}
      AND NOT EXISTS (SELECT 1 FROM "DocumentIndex" d WHERE d."fileId" = f."id")
    -- A file that is being deleted is skipped: waiting for it could deadlock with the deletion.
    FOR KEY SHARE OF f SKIP LOCKED
    ON CONFLICT DO NOTHING`;
}

async function claimDocument(): Promise<ClaimedDocument | undefined> {
  const [document] = await prisma.$queryRaw<ClaimedDocument[]>`
    WITH candidate AS (
      SELECT d."fileId"
      FROM "DocumentIndex" d
      JOIN "AiAccess" a ON a."organizationId" = d."organizationId" AND a."enabled"
      WHERE (d."status" = 'PENDING' AND d."nextAttemptAt" <= NOW())
         OR (d."status" = 'PROCESSING' AND d."lockedAt" <= NOW() - ${LOCK_MINUTES}::int * INTERVAL '1 minute')
      ORDER BY d."nextAttemptAt"
      LIMIT 1
      FOR UPDATE OF d SKIP LOCKED
    )
    UPDATE "DocumentIndex" AS d
    SET "status" = 'PROCESSING',
        "lockedAt" = NOW(),
        "lockToken" = gen_random_uuid()::text,
        "attempts" = d."attempts" + 1,
        "updatedAt" = NOW()
    FROM candidate, "File" f
    WHERE d."fileId" = candidate."fileId" AND f."id" = d."fileId"
    RETURNING d."fileId", d."organizationId", d."attempts", d."lockToken",
              f."originalName", f."size", f."storageKey"`;
  return document;
}

// Changes the job only while this worker still holds it.
const settle = (document: ClaimedDocument, data: Prisma.DocumentIndexUpdateManyMutationInput) =>
  prisma.documentIndex.updateMany({
    where: { fileId: document.fileId, lockToken: document.lockToken },
    data: { ...data, lockedAt: null, lockToken: null },
  });

// As app_user, so RLS applies to the text. Returns false if the job was lost or the file deleted.
async function save(document: ClaimedDocument, chunks: Chunk[], embeddings: number[][], tokens: number): Promise<boolean> {
  const { fileId, organizationId, lockToken } = document;
  const lost = new Error("lost");
  try {
    await tenantDb.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL ROLE app_user;`;
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${organizationId}, TRUE)`;

      // Locks are taken in the order deletions take them (organization, file, index row), to avoid
      // deadlocks. This insert takes the organization's.
      if (tokens > 0) await tx.usageEvent.create({ data: { organizationId, metric: "AI_TOKENS", quantity: tokens } });
      await tx.$queryRaw`SELECT 1 AS "locked" FROM "File" WHERE "id" = ${fileId} FOR KEY SHARE`;
      const { count } = await tx.documentIndex.updateMany({
        where: { fileId, lockToken },
        data: {
          status: "READY", failureCode: null, chunkCount: chunks.length, embeddingModel: EMBEDDING_MODEL,
          lockedAt: null, lockToken: null,
        },
      });
      if (count === 0) throw lost;

      await tx.documentChunk.deleteMany({ where: { fileId } });
      for (let i = 0; i < chunks.length; i += INSERT_BATCH) {
        const rows = chunks.slice(i, i + INSERT_BATCH).map((chunk, j) => Prisma.sql`(
          ${randomUUID()}, ${organizationId}, ${fileId}, ${chunk.ordinal}::int, ${chunk.page}::int, ${chunk.heading}::text,
          ${chunk.content}, ${JSON.stringify(embeddings[i + j])}::vector)`);
        await tx.$executeRaw`
          INSERT INTO "DocumentChunk"
            ("id", "organizationId", "fileId", "ordinal", "page", "heading", "content", "embedding")
          VALUES ${Prisma.join(rows)}`;
      }
    }, { timeout: SAVE_TIMEOUT_MS });
    return true;
  } catch (error) {
    if (error === lost) return false;
    throw error;
  }
}

// Voyage charged for these although nothing was saved.
async function recordUnsavedTokens({ fileId, organizationId }: ClaimedDocument, tokens: number, logger: WorkerLogger) {
  if (tokens === 0) return;
  try {
    await getTenantPrisma(organizationId).usageEvent.create({ data: { organizationId, metric: "AI_TOKENS", quantity: tokens } });
  } catch (error) {
    // The workspace may be gone too.
    logger.warn({ fileId, tokens, err: safeErrorSummary(error) }, "Tokens of an unfinished document were not recorded");
  }
}

export type DocumentResult = "indexed" | "failed" | "retry" | "lost" | "idle";

export async function processNextDocument(deps: WorkerDeps = {}): Promise<DocumentResult> {
  const { embed: embedTexts = embed, read = readStoredObject, extract = extractSections, logger = console, signal } = deps;
  const document = await claimDocument();
  if (!document) return "idle";

  const { fileId, attempts } = document;
  const startedAt = Date.now();
  let tokens = 0;
  const giveBack = () => settle(document, { status: "PENDING", attempts: attempts - 1, nextAttemptAt: new Date() });
  try {
    // Taken over after repeated crashes: this file may be what kills the worker.
    if (attempts > MAX_ATTEMPTS) {
      await settle(document, { status: "FAILED", failureCode: "UNAVAILABLE" });
      logger.error({ fileId, attempts }, "Document indexing failed: its worker kept stopping");
      return "failed";
    }

    const kind = documentKind(document.originalName);
    if (!kind) throw new DocumentError("UNREADABLE");
    if (document.size > MAX_FILE_BYTES) throw new DocumentError("TOO_LARGE");

    const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    const bytes = await read(document.storageKey, MAX_FILE_BYTES, signal ? AbortSignal.any([timeout, signal]) : timeout);
    const chunks = chunkSections(await extract(kind, bytes, { signal }));
    if (chunks.length > MAX_CHUNKS) throw new DocumentError("TOO_MUCH_TEXT");

    const embeddings: number[][] = [];
    for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
      // Withdrawing access stops a document that is already being indexed, too.
      if (!(await prisma.aiAccess.findUnique({ where: { organizationId: document.organizationId } }))?.enabled) {
        await recordUnsavedTokens(document, tokens, logger);
        await giveBack();
        return "retry";
      }
      const texts = chunks.slice(i, i + EMBED_BATCH).map(({ content }) => content);
      const result = await embedTexts(texts, "document", { timeoutMs: EMBED_TIMEOUT_MS, signal });
      embeddings.push(...result.embeddings);
      tokens += result.totalTokens;
    }

    if (!(await save(document, chunks, embeddings, tokens))) {
      await recordUnsavedTokens(document, tokens, logger);
      logger.info({ fileId }, "Document was deleted or taken over while it was indexed");
      return "lost";
    }
    logger.info({ fileId, chunks: chunks.length, tokens, ms: Date.now() - startedAt }, "Document indexed");
    return "indexed";
  } catch (error) {
    await recordUnsavedTokens(document, tokens, logger);
    if (signal?.aborted) {
      await giveBack();
      return "retry";
    }

    const failureCode =
      error instanceof DocumentError ? error.code
      : error instanceof ObjectTooLargeError ? "TOO_LARGE"
      : (error instanceof EmbeddingError && !error.retryable) || attempts >= MAX_ATTEMPTS ? "UNAVAILABLE"
      : null;
    if (failureCode) {
      await settle(document, { status: "FAILED", failureCode });
      logger.warn({ fileId, failureCode, attempts, err: safeErrorSummary(error) }, "Document cannot be indexed");
      return "failed";
    }
    const nextAttemptAt = new Date(Date.now() + RETRY_MINUTES[attempts - 1] * 60_000);
    await settle(document, { status: "PENDING", nextAttemptAt });
    logger.warn({ fileId, attempts, nextAttemptAt, err: safeErrorSummary(error) }, "Document indexing will be retried");
    return "retry";
  }
}

// One document at a time. More worker processes may run beside it: see claimDocument.
export function startDocumentWorker({ intervalMs = 5000, ...deps }: WorkerDeps & { intervalMs?: number } = {}) {
  const { logger = console } = deps;
  const controller = new AbortController();
  const { signal } = controller;

  const loop = (async () => {
    while (!signal.aborted) {
      try {
        await enqueueMissingDocuments();
        while (!signal.aborted && (await processNextDocument({ ...deps, signal })) !== "idle");
      } catch (error) {
        logger.error({ err: safeErrorSummary(error) }, "Document worker could not reach its queue");
      }
      if (signal.aborted) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, intervalMs);
        function done() {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        }
        signal.addEventListener("abort", done, { once: true });
      });
    }
  })();

  return {
    async stop() {
      controller.abort();
      await loop;
    },
  };
}
