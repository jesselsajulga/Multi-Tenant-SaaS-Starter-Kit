-- CreateTable
CREATE TABLE "File" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" BIGINT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "folderId" TEXT,
    "uploadedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "File_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "File_storageKey_key" ON "File"("storageKey");

-- CreateIndex
CREATE INDEX "File_organizationId_projectId_idx" ON "File"("organizationId", "projectId");

-- CreateIndex
CREATE INDEX "File_organizationId_projectId_folderId_idx" ON "File"("organizationId", "projectId", "folderId");

-- CreateIndex
CREATE INDEX "File_uploadedById_idx" ON "File"("uploadedById");

-- AddForeignKey
ALTER TABLE "File" ADD CONSTRAINT "File_projectId_organizationId_fkey" FOREIGN KEY ("projectId", "organizationId") REFERENCES "Project"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "File" ADD CONSTRAINT "File_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "Folder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "File" ADD CONSTRAINT "File_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Enable tenant isolation
GRANT USAGE ON SCHEMA public TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON "File" TO app_user;

ALTER TABLE "File" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "File" FORCE ROW LEVEL SECURITY;

CREATE POLICY file_tenant_isolation ON "File"
    USING (
        "organizationId" = current_setting('app.current_tenant_id', TRUE)
    )
    WITH CHECK (
        "organizationId" = current_setting('app.current_tenant_id', TRUE)
    );

-- Ensure file size cannot be negative
ALTER TABLE "File"
    ADD CONSTRAINT "File_size_nonnegative"
    CHECK ("size" >= 0);

-- Ensure a file's folder belongs to the same project and organization
CREATE OR REPLACE FUNCTION enforce_file_folder_scope()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW."folderId" IS NOT NULL AND NOT EXISTS (
        SELECT 1
        FROM "Folder" f
        WHERE f."id" = NEW."folderId"
          AND f."organizationId" = NEW."organizationId"
          AND f."projectId" = NEW."projectId"
        FOR KEY SHARE
    ) THEN
        RAISE EXCEPTION
            'File folder must belong to the same organization and project'
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER file_folder_scope_check
BEFORE INSERT OR UPDATE OF "folderId", "organizationId", "projectId"
ON "File"
FOR EACH ROW
EXECUTE FUNCTION enforce_file_folder_scope();
