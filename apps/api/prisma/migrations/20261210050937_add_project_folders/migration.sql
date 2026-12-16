/*
  Warnings:

  - A unique constraint covering the columns `[id,organizationId]` on the table `Project` will be added. If there are existing duplicate values, this will fail.

*/
-- CreateTable
CREATE TABLE "Folder" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "parentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Folder_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Folder_organizationId_projectId_parentId_idx" ON "Folder"("organizationId", "projectId", "parentId");

-- CreateIndex
CREATE UNIQUE INDEX "Project_id_organizationId_key" ON "Project"("id", "organizationId");

-- AddForeignKey
ALTER TABLE "Folder" ADD CONSTRAINT "Folder_projectId_organizationId_fkey" FOREIGN KEY ("projectId", "organizationId") REFERENCES "Project"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Folder" ADD CONSTRAINT "Folder_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Folder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Grant permissions to the tenant application role
GRANT USAGE ON SCHEMA public TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON "Folder" TO app_user;

-- Enable and force Row-Level Security
ALTER TABLE "Folder" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Folder" FORCE ROW LEVEL SECURITY;

-- Enforce organization-level tenant isolation
CREATE POLICY folder_tenant_isolation ON "Folder"
  USING ("organizationId" = current_setting('app.current_tenant_id', TRUE));

-- Validate that parent folders belong to the same project and organization
CREATE OR REPLACE FUNCTION enforce_folder_parent_scope()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  parent_exists BOOLEAN;
  creates_cycle BOOLEAN;
BEGIN
  -- Prevent folders from being moved between projects or organizations
  IF TG_OP = 'UPDATE' AND (
    NEW."projectId" IS DISTINCT FROM OLD."projectId"
    OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId"
  ) THEN
    RAISE EXCEPTION
      'A folder cannot be moved between projects or organizations'
      USING ERRCODE = '23514';
  END IF;

  -- Root folders do not need parent validation
  IF NEW."parentId" IS NULL THEN
    RETURN NEW;
  END IF;

  -- Serialize hierarchy changes within the same project
  PERFORM pg_advisory_xact_lock(
    hashtextextended(NEW."projectId", 0)
  );

  -- Verify parent belongs to the same project and organization
  SELECT EXISTS (
    SELECT 1
    FROM "Folder" parent
    WHERE parent."id" = NEW."parentId"
      AND parent."projectId" = NEW."projectId"
      AND parent."organizationId" = NEW."organizationId"
  )
  INTO parent_exists;

  IF NOT parent_exists THEN
    RAISE EXCEPTION
      'Parent folder must belong to the same project and organization'
      USING ERRCODE = '23514';
  END IF;

  -- Prevent circular folder hierarchies
  WITH RECURSIVE ancestors AS (
    SELECT "id", "parentId"
    FROM "Folder"
    WHERE "id" = NEW."parentId"

    UNION

    SELECT folder."id", folder."parentId"
    FROM "Folder" folder
    INNER JOIN ancestors
      ON folder."id" = ancestors."parentId"
  )
  SELECT EXISTS (
    SELECT 1
    FROM ancestors
    WHERE "id" = NEW."id"
  )
  INTO creates_cycle;

  IF creates_cycle THEN
    RAISE EXCEPTION
      'Folder hierarchy cannot contain circular references'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

-- Run validation whenever folder ownership or parent changes
CREATE TRIGGER folder_parent_scope_check
BEFORE INSERT OR UPDATE OF "parentId", "projectId", "organizationId"
ON "Folder"
FOR EACH ROW
EXECUTE FUNCTION enforce_folder_parent_scope();
