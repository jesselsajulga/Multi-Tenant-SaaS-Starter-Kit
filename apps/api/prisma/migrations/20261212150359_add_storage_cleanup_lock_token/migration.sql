/*
  Warnings:

  - A unique constraint covering the columns `[lockToken]` on the table `StorageCleanupJob` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "StorageCleanupJob" ADD COLUMN     "lockToken" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "StorageCleanupJob_lockToken_key" ON "StorageCleanupJob"("lockToken");
