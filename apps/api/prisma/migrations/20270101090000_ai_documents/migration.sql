-- pgvector, for search by meaning. Needs a superuser: it is not a trusted extension.
CREATE EXTENSION IF NOT EXISTS vector;

-- CreateEnum
CREATE TYPE "DocumentIndexStatus" AS ENUM ('PENDING', 'PROCESSING', 'READY', 'FAILED');

-- CreateTable
CREATE TABLE "AiAccess" (
    "organizationId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AiAccess_pkey" PRIMARY KEY ("organizationId")
);

-- CreateTable
CREATE TABLE "DocumentIndex" (
    "fileId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "status" "DocumentIndexStatus" NOT NULL DEFAULT 'PENDING',
    "failureCode" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMP(3),
    "lockToken" TEXT,
    "chunkCount" INTEGER,
    "embeddingModel" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DocumentIndex_pkey" PRIMARY KEY ("fileId")
);

-- CreateTable
CREATE TABLE "DocumentChunk" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "page" INTEGER,
    "heading" TEXT,
    "content" TEXT NOT NULL,
    "embedding" vector(1024) NOT NULL,

    CONSTRAINT "DocumentChunk_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DocumentIndex_lockToken_key" ON "DocumentIndex"("lockToken");

-- CreateIndex
CREATE INDEX "DocumentIndex_status_nextAttemptAt_idx" ON "DocumentIndex"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "DocumentIndex_fileId_organizationId_key" ON "DocumentIndex"("fileId", "organizationId");

-- CreateIndex
CREATE INDEX "DocumentChunk_organizationId_idx" ON "DocumentChunk"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "DocumentChunk_fileId_ordinal_key" ON "DocumentChunk"("fileId", "ordinal");

-- CreateIndex
CREATE UNIQUE INDEX "File_id_organizationId_key" ON "File"("id", "organizationId");

-- AddForeignKey
ALTER TABLE "AiAccess" ADD CONSTRAINT "AiAccess_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocumentIndex" ADD CONSTRAINT "DocumentIndex_fileId_organizationId_fkey" FOREIGN KEY ("fileId", "organizationId") REFERENCES "File"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocumentChunk" ADD CONSTRAINT "DocumentChunk_fileId_organizationId_fkey" FOREIGN KEY ("fileId", "organizationId") REFERENCES "File"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- Keyword search. Prisma cannot describe an index on an expression.
CREATE INDEX "DocumentChunk_content_search_idx" ON "DocumentChunk" USING GIN (to_tsvector('english', "content"));

-- Tenant isolation. AiAccess has no policy: workspace queries never read it.
ALTER TABLE "AiAccess" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AiAccess" FORCE ROW LEVEL SECURITY;
ALTER TABLE "DocumentIndex" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "DocumentIndex" FORCE ROW LEVEL SECURITY;
ALTER TABLE "DocumentChunk" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "DocumentChunk" FORCE ROW LEVEL SECURITY;

CREATE POLICY document_index_tenant_isolation ON "DocumentIndex"
    USING ("organizationId" = current_setting('app.current_tenant_id', TRUE))
    WITH CHECK ("organizationId" = current_setting('app.current_tenant_id', TRUE));

CREATE POLICY document_chunk_tenant_isolation ON "DocumentChunk"
    USING ("organizationId" = current_setting('app.current_tenant_id', TRUE))
    WITH CHECK ("organizationId" = current_setting('app.current_tenant_id', TRUE));

-- Least privilege; tests/db-privileges.test.ts pins this list. No login of the API can approve an
-- organization, and the one that bypasses RLS cannot read document text.
GRANT SELECT, UPDATE ON "DocumentIndex" TO app_user;
GRANT SELECT, INSERT, DELETE ON "DocumentChunk" TO app_user;
GRANT SELECT ON "AiAccess" TO app_system;
GRANT SELECT, INSERT, UPDATE ON "DocumentIndex" TO app_system;
