-- CreateEnum
CREATE TYPE "StorageCleanupStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED');

-- CreateTable
CREATE TABLE "StorageCleanupJob" (
    "id" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "bucket" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "status" "StorageCleanupStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StorageCleanupJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StorageCleanupJob_storageKey_key" ON "StorageCleanupJob"("storageKey");

-- CreateIndex
CREATE INDEX "StorageCleanupJob_status_nextAttemptAt_idx" ON "StorageCleanupJob"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "StorageCleanupJob_organizationId_projectId_idx" ON "StorageCleanupJob"("organizationId", "projectId");
-- Allow tenant-scoped requests to enqueue cleanup jobs.
GRANT USAGE ON SCHEMA public TO app_user;
GRANT INSERT ON "StorageCleanupJob" TO app_user;

-- Enforce tenant isolation for cleanup job creation.
ALTER TABLE "StorageCleanupJob" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "StorageCleanupJob" FORCE ROW LEVEL SECURITY;

CREATE POLICY storage_cleanup_job_insert_tenant
ON "StorageCleanupJob"
FOR INSERT
WITH CHECK (
    "organizationId" = current_setting('app.current_tenant_id', TRUE)
);
