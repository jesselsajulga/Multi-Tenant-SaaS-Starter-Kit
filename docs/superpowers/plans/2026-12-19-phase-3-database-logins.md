# Phase 3: limited database logins

**Goal:** the running API never connects to PostgreSQL as a superuser.

**Decision (owner, 2026-12-19):** two logins, one for workspace data and one for system work.

## Approaches considered

- One limited login: smaller, but switching back from `app_user` still reaches every workspace.
- **Two logins (chosen).**
- Three logins (separate worker): stricter, one more password. Can be added later.

## Design

| Login | Used by | Can do |
|---|---|---|
| `app_tenant` | `getTenantPrisma`, `getUserPrisma`, the raw workspace transactions | Nothing itself. `NOINHERIT`, member of `app_user` only, so a query that forgets `SET LOCAL ROLE app_user` fails |
| `app_system` | sign-in, authorization, Stripe, workspace deletion, invitation acceptance, worker | `BYPASSRLS`, with only the table grants below |
| `postgres` (`DATABASE_URL`) | migrations and `db:setup` only | Everything |

- Not superusers, do not own tables: no DDL, no `TRUNCATE`, cannot disable the audit trigger.
- `BYPASSRLS` keeps `verifyStorageCleanupAccess()` valid as it is. `pg_control_system()` (bucket
  ownership marker) was checked to work for a plain login.
- New settings `TENANT_DATABASE_URL` and `SYSTEM_DATABASE_URL`. The API refuses to start if one is
  missing or connects as a superuser. No fallback to `DATABASE_URL`.
- The migration creates both roles if missing (`NOLOGIN`) and grants tables. `db:setup` gives them
  login and the passwords from the two settings.
- Cascading deletes run as the table owner, so `app_system` needs no `DELETE` on `AuditLog`.

### `app_system` grants (starting point; `db-privileges.test.ts` pins the final list)

| Table | Grants |
|---|---|
| User, Subscription, UsageSyncLog, Notification, StorageCleanupJob | SELECT, INSERT, UPDATE |
| Session, OrganizationMember | SELECT, INSERT, DELETE |
| EmailToken, Organization | SELECT, INSERT, UPDATE, DELETE |
| Identity, AuditLog, StripeEvent | SELECT, INSERT |
| OrganizationInvitation | SELECT, UPDATE |
| File | SELECT, UPDATE (row locks), DELETE |
| Project, UsageEvent | SELECT |
| Folder, FeatureFlag, OrganizationSsoConnection, `_prisma_migrations` | none |

## What this does not fix

The workspace is chosen by a database setting (`app.current_tenant_id`). Someone able to run their
own SQL on the workspace connection could still change that setting, and `app_user` can list
workspace ids. This phase removes access to password hashes, sessions and tokens from that
connection, and all superuser powers; it does not make injected SQL harmless. Follow-up for the
roadmap: row policies on `Organization` and `User`, so ids cannot be listed.

## Tasks

- [x] **Roles:** migration, `scripts/setup-db.ts`. Tests first in `db-privileges.test.ts`: exact grants
      for both roles; neither is superuser; `app_tenant` gets "permission denied" before `SET ROLE`
      and after `RESET ROLE`; `app_system` cannot delete audit rows or alter tables
- [x] **Connections:** `src/db.ts` exports `prisma` (system) and `tenantDb` (tenant); switch the raw
      transactions in files (3), folders (2), projects (1), invitations (resend); startup check and
      shutdown of both in `server.ts`
- [x] **Tests and CI:** `vitest.config.ts`, `tests/isolated-db.ts`, `e2e/playwright.config.ts` and the
      workflow pass both addresses. Test setup that needs more than the app may do uses an admin
      client in `test-utils.ts`; grants are never widened to make a test pass
- [x] **Verify:** full API suite, storage integration suites, browser suite, all on the new logins
- [x] **Docs:** `CLAUDE.md`, `ROADMAP.md`, setup steps for the two settings

## Rollout on the dev machine

1. Owner adds the two settings to `.env` (agents may not open it).
2. `npx prisma migrate deploy`, then `npm run db:setup`, then restart the API.

## Risks

- A missing grant makes a feature fail with a 500. It fails closed, and the suites should catch it.
- Creating a `BYPASSRLS` role needs a superuser; some hosted databases may not allow it. Check when
  choosing the production host (Phase 11).
- Two pools double the API's maximum connections (10 to 20 per instance).
