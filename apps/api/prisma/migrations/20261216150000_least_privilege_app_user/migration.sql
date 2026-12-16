-- Least privilege for app_user, the role tenant- and user-scoped queries run as
-- (SET LOCAL ROLE app_user in src/db.ts and the raw tenant transactions).
--
-- Older setups granted ALL on every existing table (scripts/setup-db.ts, grant.ts), so
-- privileges depended on when that ran. Start from nothing and grant exactly what the
-- application uses. Never TRUNCATE, REFERENCES or TRIGGER: TRUNCATE ignores RLS and the
-- AuditLog immutability trigger. Foreign-key checks run as the table owner, so app_user
-- needs no access to the tables its rows reference.
--
-- Every later migration that adds a table app_user uses must grant it explicitly here
-- in the same style; tests/db-privileges.test.ts holds the expected matrix.

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM app_user;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM app_user;
GRANT USAGE ON SCHEMA public TO app_user;

-- Tenant data (RLS on every one of these).
GRANT SELECT, INSERT, UPDATE, DELETE ON
    "Project", "Folder", "File", "OrganizationInvitation", "Notification", "Subscription", "FeatureFlag"
    TO app_user;

-- Append-only: written and read, never changed (triggers block UPDATE/DELETE as well).
GRANT SELECT, INSERT ON "AuditLog", "UsageEvent" TO app_user;

-- File deletion queues object cleanup; only the worker (privileged role) reads the queue.
GRANT INSERT ON "StorageCleanupJob" TO app_user;

-- Joined, not queried directly: the invitation inbox and list (inviter email) and the
-- notification feed (organization name). Prisma selects only "id" plus these columns.
-- Column grants keep password hashes and everything else out of reach.
GRANT SELECT ("id", "name") ON "Organization" TO app_user;
GRANT SELECT ("id", "email") ON "User" TO app_user;

-- Deliberately no access: OrganizationMember, Session, UsageSyncLog, StripeEvent, Identity,
-- OrganizationSsoConnection, _prisma_migrations. Membership, authentication, webhooks and
-- usage sync run on the privileged connection before or outside any tenant context.
