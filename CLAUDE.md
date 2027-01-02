# CLAUDE.md

This file provides guidance for Claude Code when working in this repository. Follow these project-specific conventions and preserve the established architecture and security invariants.

## 1. Repository Layout

Two independent npm applications; there is no root npm workspace.

- `apps/api` — Fastify 5, TypeScript, Prisma 7.10.1, PostgreSQL, authentication, billing, storage, and background workers.
- `apps/web` — Next.js 16, React 19, Tailwind CSS 4, Radix UI, and Recharts.
- `e2e` — Playwright browser tests; its own npm package (see `e2e/README.md`).
- `packages/*` — currently empty and unused.

Infrastructure:

- PostgreSQL 15 with pgvector — built from `docker/postgres/Dockerfile`, host port `5433`, container port `5432`.
  Keep the Alpine base: a Debian image cannot safely reuse the existing volume.
- Silo — S3-compatible object storage, API port `9000`, console port `9001`.
- Mailpit — local mail catcher, SMTP port `1025`, inbox `http://localhost:8025`. Nothing leaves it.
- API — port `4000` (`PORT` overrides it).
- Web — port `3000`.
- Browser tests — their own API on `4100` and web on `3100` (build folder `.next-e2e`), started by
  Playwright beside the dev servers. Silo's CORS allows both `3000` and `3100`.

Run npm commands from the relevant application directory.

## 2. Development Setup and Commands

### Infrastructure and database setup

Start infrastructure:

```bash
docker compose up -d
```

Initialize a database for the first time:

```bash
cd apps/api
npm run db:setup
```

Database setup is database-specific. A newly created database does not automatically have the required migrations, grants, or initialization.

Apply migrations and regenerate Prisma Client when needed:

```bash
npx prisma migrate dev
npx prisma generate
```

### API

```bash
cd apps/api
npm run dev
npm run build
npm test
```

Run one test file or a named test:

```bash
npx vitest run tests/files.test.ts -t "name"
```

`npm run build` also patches `import.meta.url` in the generated Prisma client. Preserve the existing build script; do not replace it with plain `tsc`.

### Storage integration tests

Use the dedicated `STORAGE_CLEANUP_TEST_DATABASE_URL` configuration and an isolated test database:

```bash
STORAGE_CLEANUP_TEST_DATABASE_URL="postgresql://..." npx vitest run tests/storage-lifecycle.integration.test.ts tests/storage-cleanup.worker.integration.test.ts
```

The integration-test guard checks database identity and the required database comment marker before allowing writes. An advisory lock serializes the suites.

The dedicated local test database has been named `saas_starter_worker_test`; CI uses `saas_storage_it`. Confirm the target database before running integration tests.

### Web

```bash
cd apps/web
npm run dev
npm run build
npm run lint
```

### Browser tests

```bash
cd e2e
npm test          # Playwright starts its own API (4100) and web (3100)
npm run test:guard
```

They use database `saas_e2e` (marked `COMMENT ON DATABASE saas_e2e IS 'e2e-browser-test'`) and
bucket `saas-e2e`, via `E2E_DATABASE_URL` in `e2e/.env`. `e2e/scripts/guard.mjs` runs before the
test API starts and refuses any database without the marker, the dev database, or the dev bucket.
Preserve it. The test API runs with `NODE_ENV=test` (rate limits off) and the cleanup worker off;
the test bucket is never claimed. One-time setup is in `e2e/README.md`.

### Test safety

API tests may use the database configured through `.env`. Some suites write to that database.

- Never assume `npm test` uses an isolated database.
- Run database integration tests only against a verified disposable test database.
- Preserve database identity checks, isolation guards, and advisory locks.
- Use focused test-file and test-name filters when practical.
- Suites without their own guard (e.g. `files.test.ts`) use `DATABASE_URL`. To keep them off the dev database, set `DATABASE_URL` to the marked test database on the command line; `vitest.config.ts` loads `.env` with dotenv, which does not override variables already set, and moves the app's two logins onto whatever database `DATABASE_URL` names. Keep that (and the same in `tests/isolated-db.ts` and `e2e/scripts/guard.mjs`): otherwise a test run writes to the dev database.
- Test setup that the app's logins may not do uses `adminDb` (`tests/admin-db.ts`). Never widen a grant to make a test pass.

The following files in `apps/api` are ad-hoc scripts, not test suites:

- `test-*.ts`
- `clear.ts`

Do not assume these are safe to execute. In particular, inspect the behavior of `clear.ts` before considering it for any task.

## 3. Architecture and API Conventions

### API structure

- Fastify routes are registered through `apps/api/src/app.ts`.
- Route registration is flat; do not assume routes are automatically nested by plugin registration.
- Validate request parameters, query strings, and bodies using the established Zod schemas.
- Preserve existing response and error conventions.

### Organization scoping

Organization context depends on the route:

- `/projects`, `/projects/:id/folders`, and `/projects/:id/files` use the `x-organization-id` request header.
- `/organizations/:organizationId/*` routes obtain the organization ID from the URL path.

Follow the existing route convention. Do not treat the header and path parameter as interchangeable.

### Authorization

Use the established authorization helpers:

- `authorizeOrganizationAccess`
- `authorizeRequest`

These helpers return `{ error, code, status }` on failure. Routes must check for the `error` property rather than assuming authorization always throws an exception.

Project update and delete require `OWNER` (`authorizeRequest(request, userId, "OWNER")`). Files and folders are open to every workspace member.

Authorization must remain enforced on the backend. Frontend visibility is not a security boundary.

### ESM and NodeNext

Preserve the established dynamic Stripe import pattern where required:

```typescript
const stripeModule = await import("../stripe/client.js");
```

This pattern addresses an ESM/NodeNext initialization issue fixed in commit `569a8fc`. Do not casually replace it with a static import.

## 4. Authentication and Sessions

- Passwords use Argon2 hashing.
- Sessions use opaque tokens stored as hashes in the database.
- Session cookies are HttpOnly and use SameSite=Lax.
- Preserve session validation, expiration, and revocation behavior. Sessions last a fixed 7 days, never
  extended by activity. Each sign-in deletes all expired ones (`deleteExpiredSessions`), after its own
  session is saved and without waiting.
- Google SSO uses OIDC and PKCE.
- Preserve state validation, nonce validation, PKCE verification, and redirect validation. The nonce
  lives in the `sso_state` cookie; an ID token with a missing or different one is refused.
- Google sign-in never links to an existing password account. Linking happens only from `/account`
  (`POST /auth/sso/:provider/link`): signed in, current password, verified email, and a Google address
  equal to the account's. The callback re-checks the session, both verified emails and the address; keep
  that, because `sso_state` (which holds `linkUserId`) is not signed.
- `User.emailVerifiedAt` is the only proof that a user owns their address (verification or
  invitation link, password reset or Google). Creating a workspace and sending invitations
  require it. Accepting by emailed link sets it: the link went to that address.
- The emailed link is the only way to accept or decline an invitation. Do not add an endpoint that
  responds by invitation ID.
- Verifying needs a session for the same account. Keep it: otherwise someone can register another
  person's address and have that person's click verify it.
- Emailed links live in `EmailToken` (hash only, single use, one per user and purpose; see
  `src/auth/email-tokens.ts`). A password reset deletes every session; a password change deletes
  all but the current one.
- `sendAccountEmail` sends at most one email per user and purpose every 5 minutes; `EmailToken.createdAt`
  is the last send. Keep its conditional writes: they stop simultaneous requests from both sending.
- Every password change or reset emails the owner a notice (`sendPasswordChangedEmail`) after it is
  saved. It has no cooldown and carries no token; a send failure keeps the new password.
- `POST /auth/forgot-password` must answer the same, without waiting, whether or not the account exists.

Never expose passwords, session tokens, invitation tokens, OAuth codes, state values, or secrets through logs or API responses.

Invitation emails (`src/email/`) are sent after the invitation is saved; a send failure keeps it
(`emailSent: false`, owner can resend) and logs only `safeErrorSummary`. Revoking sends an email too,
unless the invitation has expired. Neither creates a notification. Never log the accept
link or the recipient address. Escape owner-chosen text in email HTML; keep line breaks out of
subjects.

## 5. Tenant Isolation, Transactions, and RLS

### Database logins

The API connects as two limited logins (`src/db.ts`), never as the tables' owner:

- `tenantDb` (`TENANT_DATABASE_URL`, login `app_tenant`): workspace data, through `getTenantPrisma`,
  `getUserPrisma` and the raw transactions below. It holds no privileges itself and does not inherit
  `app_user`'s, so a query without `SET LOCAL ROLE app_user` fails.
- `prisma` (`SYSTEM_DATABASE_URL`, login `app_system`): the privileged workflows below. It bypasses RLS,
  so it has only the table grants those workflows use.

`DATABASE_URL` (the owner) is for migrations and `db:setup` only; do not fall back to it. The server
refuses to start unless each address connects as its own limited login (`assertLimitedLogins`). Migrations own what the logins may do; `db:setup` sets their passwords.
Limit: the workspace is chosen by a database setting, so injected SQL on `tenantDb` could still change it.

### Tenant Prisma

`getTenantPrisma(organizationId)` establishes a transaction-local application role and tenant context for PostgreSQL RLS.

Use it for ordinary tenant-scoped database operations.

### Atomic tenant writes using raw transactions

Some tenant workflows require multiple database writes to commit atomically. These use raw `tenantDb.$transaction()` with the tenant RLS context established inside that same transaction.

The established pattern starts with:

```sql
SET LOCAL ROLE app_user;
SELECT set_config('app.current_tenant_id', $1, TRUE);
```

Pass the organization ID as the parameter for `$1`. Keep both statements inside the transaction that performs the tenant-owned operations.

This pattern is used by:

- File upload URL creation.
- File upload completion.
- File deletion.
- Folder deletion (recursive: deletes the subtree's files and queues their cleanup) and folder moves.
- Project deletion.

Do not remove the transaction-local role or tenant context from these workflows.

### Privileged operations outside RLS

The following workflows intentionally execute outside the `app_user` RLS role:

- Authentication and session lookup.
- Stripe webhook processing.
- Workspace deletion.
- Storage cleanup worker operations.
- Upload-expiry sweep operations.

Do not add `SET LOCAL ROLE app_user` to these workflows, and keep them on `prisma` (`app_system`, which cannot become `app_user`). Workspace deletion also uses the transaction-local setting `app.allow_organization_deletion`.

### Transaction boundaries

`getTenantPrisma(id).$transaction(async (tx) => ...)` is one real transaction with the tenant RLS context: everything done through `tx` commits together or not at all. Use it when a change and its audit entry must be saved together. Calls made outside it, or through `tenantPrisma` instead of `tx` inside it, each commit on their own.

`getUserPrisma` has no such override: its `$transaction()` still commits each call separately.

### User-scoped operations

Use `getUserPrisma(userId, email)` for user-scoped workflows such as notifications and invitations. Preserve its user context.

Project, folder and file activity reaches the other members through `notifyActivity`
(`src/notifications/service.ts`). Call it after the action commits, never inside its transaction: it
uses the root client, because RLS lets `app_user` write only its own notifications, and it never throws.

### RLS migrations

RLS policies and grants are maintained in handwritten SQL migrations.

Whenever introducing a new tenant-owned table:

1. Add the required RLS policy.
2. Add the appropriate database grants.
3. Preserve tenant-aware relationships and constraints.
4. Verify access under the application database role.
5. Add tests proving cross-tenant isolation.

Prisma schema declarations do not automatically create the required RLS policies.

`app_user` privileges are least-privilege and owned by migrations (`*_least_privilege_app_user`): table grants only where used, no column-only grants, never `TRUNCATE`/`REFERENCES`/`TRIGGER`, and no access to `User`, `Organization`, `OrganizationMember`, `Session`, `EmailToken`, `UsageSyncLog`, `StripeEvent`, `Identity` or `_prisma_migrations`. A tenant query that joins `User` or `Organization` is refused: after authorization, read only the names or emails needed through `prisma` (as the invitation list does). `app_system`'s grants follow the same rule (`*_limited_database_logins`). `db:setup` only creates the roles and passwords; never `GRANT ALL ON ALL TABLES`. A new table needs its grants in its migration and an entry for each role in `tests/db-privileges.test.ts`, which fails on any table it does not list.

## 6. Database and Audit Logging

### Prisma

- Prisma 7 uses `@prisma/adapter-pg`.
- Preserve the established database adapter and connection configuration.
- Do not introduce a second database access pattern without a clear requirement.

### Audit logs

- Audit logs are append-only.
- Database triggers prevent ordinary modification and deletion.
- Organization deletion has special handling.
- Use the existing audit service and event naming conventions.
- Preserve audit records for security-relevant and user-visible operations.

### Error handling

- Centralized API and server error handlers use sanitized error summaries and stack call sites.
- Storage worker errors and `lastError` are sanitized through `src/storage/safe-error.ts`.
- Preserve `safeErrorSummary` and `safeStackFrames` protections.
- Never reintroduce raw SDK, database, or driver error logging.
- Never log credentials, authentication tokens, or sensitive request data.
- Client errors (4xx) return their error message. In production, server errors (5xx) return only `Internal Server Error`.

## 7. Billing and External Integrations

### Stripe

- Stripe handles subscription and billing workflows.
- Webhook signature verification requires the raw request body. Do not replace it with parsed JSON.
- Preserve webhook idempotency.
- Do not trust client-provided subscription or billing state.
- Preserve the dynamic import pattern documented in the ESM and NodeNext section.

External billing operations and database transactions can fail independently. Consider partial-failure and recovery behavior when modifying billing workflows.

## 8. Storage Lifecycle

### Architecture

- Silo provides S3-compatible object storage.
- Files belong to an organization and are associated with tenant-owned projects.
- File records use `PENDING` and `READY` states.
- Uploads use presigned URLs and server-side completion validation.
- Downloads require tenant ownership and `READY` status.
- Deletion requires tenant ownership but allows both `PENDING` and `READY` files. This permits users to remove stuck uploads.
- Never expose raw storage credentials or unrestricted bucket access.

### Upload contract

- Upload URLs sign the exact `Content-Length` and `Content-Type`.
- The upload-url response returns `uploadHeaders`.
- Browser clients must send the exact signed `Content-Type`.
- Send the `File` itself as the PUT body so the browser controls `Content-Length`; JavaScript must not set it manually.
- Reject zero-byte files.
- Use `application/octet-stream` when `file.type` is empty.
- Browser uploads need Silo CORS to allow the frontend origin. `docker-compose.yml` sets `MINIO_API_CORS_ALLOW_ORIGIN` to `http://localhost:3000` (server-wide; Silo has no per-bucket CORS). Other environments must set it to their real frontend URL.
- Download URLs sign `Content-Disposition: attachment` with an encoded filename (`attachmentDisposition` in `src/storage/service.ts`), so uploaded HTML/SVG never renders inline. Keep it on every download URL.

Do not modify an existing development bucket without explicit authorization.

### Upload expiry and concurrency

`src/storage/upload-expiry.ts` handles abandoned uploads.

- Expiration occurs after the presigned URL expiry plus a 15-minute grace period.
- Expired pending uploads enqueue cleanup jobs.
- Expiration writes `FILE_UPLOAD_EXPIRED` audit entries.
- The expiry sweep uses `FOR UPDATE SKIP LOCKED`, so it skips rows currently locked by another transaction.
- Completion changes a file from `PENDING` to `READY` only if the row is still `PENDING`. If it is no longer pending, completion returns `409`.
- The project lifecycle lock orders the sweep against project deletion, folder deletion and moves, and file creation. Upload-URL creation re-checks the target folder under that lock. Completion does not use the project advisory lock.
- Preserve the row-locking and conditional state-transition behavior. Do not replace it with assumptions about advisory-lock protection.
- The worker runs the expiry sweep on its reconciliation schedule.

### Cleanup jobs and worker

`StorageCleanupJob` tracks object deletion work.

- File, folder, project and workspace deletion and the upload-expiry sweep queue cleanup jobs in the same transaction, with `nextAttemptAt = uploadWindowClosesAt(createdAt)`. Any new deletion path must do the same, so an active presigned upload cannot recreate an object after cleanup.
- The worker uses `FOR UPDATE SKIP LOCKED`.
- Lock tokens protect job ownership.
- Retries and stale-lock recovery must remain functional.
- S3 deletion must be bounded by timeouts.
- Reconciliation identifies orphaned upload objects and queues cleanup jobs rather than deleting objects directly.
- Existing objects that reappear may cause completed cleanup jobs to be reopened according to the reconciliation rules.
- FAILED orphan jobs must retain their established retry and requeue behavior.
- Before starting the worker, `server.ts` calls `verifyStorageCleanupAccess()` to confirm the database role is a superuser or has `BYPASSRLS`. Preserve this startup check.

### Lock ordering

Always acquire lifecycle locks in this order:

1. Organization.
2. Project.

The project lifecycle lock coordinates relevant operations, including the expiry sweep against file creation and project deletion. Preserve the ordering across operations that acquire both locks. Reversing the order can introduce deadlocks.

### Worker lease constraint

The stale-lock duration must exceed the maximum expected processing time of a batch:

`staleLockMs > batchSize * deleteTimeoutMs + 30s`

Preserve this relationship when changing worker batch size, deletion timeout, or lease configuration.

### Ownership marker

The Silo bucket has an ownership marker identifying the database cluster and database identity. Database restoration can change the database OID, so an old marker may no longer match the restored database.

There is currently no documented ownership-recovery procedure. Do not invent one or assume that deleting the marker and reclaiming the bucket is safe.

Never rerun the original claim operation against an already claimed bucket without explicit authorization. Any recovery must first establish that no other database uses the bucket and verify the intended database and bucket identity.

### Operational restrictions

- The cleanup worker is disabled by default.
- It must only run when `STORAGE_CLEANUP_WORKER_ENABLED=true`.
- `STORAGE_CLEANUP_INTERVAL_MS` defaults to `30000`.
- Reconciliation runs at startup and periodically thereafter.
- Do not enable the worker or process existing cleanup jobs without explicit authorization.
- Preserve bounded timeouts and graceful shutdown behavior.

### Storage scripts

The repository includes:

- `claim-storage-bucket.ts`
  - Arguments: `--bucket <b> --database <db>`
- `requeue-storage-cleanup-jobs.ts`
  - Arguments: `--database <db>` with `--all` or one or more job IDs.

These scripts can change storage ownership or cleanup-job state. Verify the target database, bucket ownership, and intended job selection before invoking them. Never guess arguments or run ownership-claim or requeue operations against development resources without explicit authorization.

## 9. AI: Document Search

Design: `docs/superpowers/specs/2027-01-01-ai-phase-1-documents-and-search-design.md`.

- **Access:** AI is off unless `AI_ENABLED=true` and the workspace has an enabled `AiAccess` row (`hasAiAccess`).
  Only the operator approves one: `npm run ai:access -- --database <db> --organization <id> --enable|--disable`.
  Never add an endpoint for it, and check access before any paid call.
- **Worker:** `npm run worker:documents` (built: `worker:documents:start`) is a process of its own. It queues ready,
  supported files every 5 seconds and claims one at a time with `FOR UPDATE SKIP LOCKED` and a lock token.
  `LOCK_MINUTES` must stay above the longest run (sum in the comment beside it). `save` takes its locks in the
  order organization, file, index row; keep it, because deletions do the same.
- **Untrusted files** are parsed only in the child process of `src/ai/extract.ts`: no secrets in its environment, and
  limits on time, heap, total memory and text length. Never parse an upload in the API or the worker itself.
- **Tables:** `DocumentChunk` holds document text. `app_user` reads and writes it under RLS; `app_system` has no access
  to it. `DocumentIndex` is the queue and status of each file. Deleting a file deletes both.
- **Search** combines exact vector distance and keywords in one tenant transaction. There is no vector index: an
  approximate one could hide matches behind the workspace filter.
- **Never log** passages, questions, file names or the Voyage key, nor put questions in URLs. Tests never call Voyage AI;
  only `npm run eval:search` does, on a marked test database with invented documents.
- Indexing and searching record `AI_TOKENS` usage events.

## 10. Environment and CI

### Environment configuration

Relevant environment variables include:

- `DATABASE_URL` — the owner, for migrations and `db:setup`; `TENANT_DATABASE_URL`, `SYSTEM_DATABASE_URL` — the API's logins (section 5).
- `FRONTEND_URL`
- `NEXT_PUBLIC_API_URL`
- `STRIPE_PRICE_PRO`
- `STRIPE_*` — Stripe credentials and webhook configuration.
- `GOOGLE_*` — Google OAuth/OIDC configuration.
- `S3_*` — storage configuration. All required S3 variables must be present when the relevant code loads; `S3_FORCE_PATH_STYLE` is optional.
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_SECURE`, `EMAIL_FROM` — email. Unset `SMTP_HOST`:
  development sends to Mailpit (`localhost:1025`), `NODE_ENV=test` uses a no-network transport,
  production refuses to start. Browser tests point the test API at Mailpit.
- `STORAGE_CLEANUP_TEST_DATABASE_URL`
- `AI_ENABLED`, `VOYAGE_API_KEY` (required when AI is enabled), `VOYAGE_API_URL` (tests only) — section 9.
- `STORAGE_CLEANUP_WORKER_ENABLED`
- `STORAGE_CLEANUP_INTERVAL_MS`
- `PORT` — API listen port (default `4000`); `NEXT_DIST_DIR` — web build folder (default `.next`).
- `E2E_DATABASE_URL` — in `e2e/.env`; the browser tests' database (`saas_e2e`).

Use the current application configuration and validation schemas when adding or changing environment variables. Some variables are accessed at module import time, so preserve correct initialization order.

### PostgreSQL port

Docker Compose exposes the database on host port `5433`, not PostgreSQL's default `5432`.

### Environment files

Every environment file, examples included, is gitignored. Never commit one.

### CI

The storage cleanup integration workflow uses an isolated PostgreSQL service and a dedicated `saas_storage_it` database. It also uses fake S3 settings rather than the developer's real storage environment.

The `e2e` job runs the browser tests against its own Postgres service (database `saas_e2e`, marked
in the job) and a throwaway Silo container with CI-only credentials. The `build-and-test` job also
runs web lint (errors fail it) and the web unit tests. CI uses Node 24.

The `security` job scans the full git history for secrets (Gitleaks, pinned by checksum, values redacted) and
fails on high or critical `npm audit` findings. The workflow token is read-only.

Preserve this isolation. Never redirect CI integration tests to a developer database or real Silo bucket.

## 11. Frontend

### Framework

Stack is listed in section 1. Before making Next.js-specific changes, read the relevant guides in `node_modules/next/dist/docs/`. Do not rely on older Next.js behavior.

### Authentication and API requests

Preserve the established frontend authentication flow:

- `fetchWithSession`
- `requireSession`
- `requireOrganizationAccess`
- `api-client.ts`
- `credentials: "include"`

Inspect the existing definitions and call sites before introducing alternative request or session-handling patterns.

### Workspace structure

Workspace routes are organized under the `organizations/[organizationId]/` route tree.

Inspect the existing route tree and shared UI/layout primitives before adding pages or components. Reuse the established structure instead of introducing parallel layouts or duplicate components.

Frontend permissions are for presentation only. Backend authorization remains authoritative.

## 12. Agent Workflow and Project Safety

- Use relevant installed skills, plugins, and MCP tools when they materially improve the task. Select the smallest effective set.
- Use Graphify for relevant code relationship analysis and verify important findings against current source.
- Initialize Serena before relevant symbol-level work. Follow `.claude/rules/context7.md` for documentation lookup requirements.
- Preserve existing architecture, security invariants, and unrelated working-tree changes.
- Never read or expose `.env` secrets.
- Do not modify, stage, commit, push, deploy, reset, or perform destructive database, storage, or Docker operations without explicit authorization.
- Make the smallest correct change and report changed files, verification performed, and unresolved risks.

## 13. Known Security Limitations

The following are unresolved and must not be presented as implemented protections:

- Request logs leave out the query string (`serializeRequestForLog`) but keep the path. Never put sensitive data in a path.
- No documented storage ownership-recovery procedure exists for database restoration.

When working on these areas, distinguish existing behavior, missing implementation, operational configuration, and proposed improvements.

Update this file when permanent architectural decisions or implementation contracts change. Do not add temporary task state, test counts, local database contents, or transient operational details.