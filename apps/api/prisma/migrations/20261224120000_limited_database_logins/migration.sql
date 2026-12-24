-- The API connects as these two logins, never as the owner of the tables.
-- Roles belong to the whole server, so they may exist already (another database's migration).
-- Created without login: `npm run db:setup` sets the passwords from TENANT_DATABASE_URL and
-- SYSTEM_DATABASE_URL.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_tenant') THEN CREATE ROLE app_tenant NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_system') THEN CREATE ROLE app_system NOLOGIN; END IF;
END $$;

-- Workspace queries. Holds nothing itself: every query must SET LOCAL ROLE app_user first.
ALTER ROLE app_tenant NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS;
GRANT app_user TO app_tenant;

-- Sign-in, authorization, billing, workspace deletion and the storage worker. It bypasses RLS,
-- so it gets only the tables and actions those use. tests/db-privileges.test.ts pins this list.
ALTER ROLE app_system NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS;
GRANT USAGE ON SCHEMA public TO app_system;

GRANT SELECT, INSERT, UPDATE ON
    "User", "Subscription", "UsageSyncLog", "Notification", "StorageCleanupJob"
    TO app_system;
GRANT SELECT, INSERT, DELETE ON "Session", "OrganizationMember" TO app_system;
GRANT SELECT, INSERT, UPDATE, DELETE ON "EmailToken", "Organization" TO app_system;
GRANT SELECT, INSERT ON "Identity", "AuditLog", "StripeEvent" TO app_system;
GRANT SELECT, UPDATE ON "OrganizationInvitation" TO app_system;
GRANT SELECT, UPDATE, DELETE ON "File" TO app_system;
GRANT SELECT ON "Project", "UsageEvent" TO app_system;
