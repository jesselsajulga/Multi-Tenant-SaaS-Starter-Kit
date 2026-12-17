# Phase 9 — Browser testing: design

Status: approved by the owner (ports option A). Date: 2026-12-17.

## Intent

Phase 8 was checked by hand. Phase 9 turns those checks into browser tests that run on demand
(and later in CI), so a regression in the main user flows or in tenant isolation fails a test
instead of waiting for the next manual QA. The first passing project-files test is Phase 8's
exit test.

## Goals

- One command runs real browser tests against the real API, web app, Postgres and Silo.
- Tests can never touch the developer's database or bucket.
- First flows: sign up and sign in, create a workspace, project files (folders and files), invite
  and accept, and isolation between two users.

## Non-goals

- Running in CI (its own roadmap item, next after this).
- Visual regression, accessibility or performance testing.
- Stripe flows (Phase 6 has its own test-mode item).
- Testing real email delivery (Phase 5 does not exist yet).

## Anti-goals (a failure even if the tests pass)

- Any test run writes to the dev database or the dev bucket.
- Tests that pass only on one machine or only in a fixed order.
- Tests that weaken a security check to make testing easier (e.g. a test-only login bypass in
  the API).

## Constraints found in the code

- No root npm workspace: `apps/api` and `apps/web` are separate packages.
- The web app reads the API address from `NEXT_PUBLIC_API_URL` (default `http://localhost:4000`).
- The API's CORS origin is `FRONTEND_URL`.
- Silo allows browser uploads from one origin, set server-wide in `docker-compose.yml`
  (`MINIO_API_CORS_ALLOW_ORIGIN: "http://localhost:3000"`).
- The bucket ownership marker is checked only by the cleanup worker's reconciler. Uploads and
  downloads work without it, so a test bucket needs no claim while the worker stays off.
- Password accounts never see invitations in-app; the invitation link is the only way in. The
  raw token exists only in the API log (simulated email) or at creation time.
- `tests/isolated-db.ts` shows the established guard: refuse unless the connected database
  carries a `COMMENT ON DATABASE` marker and is not the application database.

## Approaches considered

1. **Playwright in a new root `e2e/` package (picked).** Its own `package.json` with
   `@playwright/test` and `pg`. Tests drive both apps, so they belong to neither. `pg` lets
   tests create an invitation with a known token, as the API tests already do.
2. Playwright inside `apps/web`. Simpler install, but the web app would gain a database driver
   only for tests, and the tests are not web-only.
3. Cypress. No advantage here; Playwright handles several users in isolated browser contexts,
   which the isolation tests need, and runs headless in CI easily.

## Design

### Environment

- Database `saas_e2e` on the Docker Postgres (port 5433): created once, `npm run db:setup`
  role, `npx prisma migrate deploy`, then
  `COMMENT ON DATABASE saas_e2e IS 'e2e-browser-test'`.
- Bucket `saas-e2e` on Silo, created by the API's existing `ensureStorageBucket()` on its first
  start. Never claimed; the cleanup worker stays disabled.
- The test API runs with `NODE_ENV=test`, the existing switch that turns off rate limits (sign-up
  allows 20 per hour per address; a run creates about a dozen users). The API tests use the same.
- `next dev` locks its build folder, so the test web server uses its own (`NEXT_DIST_DIR=.next-e2e`);
  the API port comes from `PORT` (today it is fixed at 4000).
- Playwright's `webServer` starts the API and web app itself with test settings:
  `DATABASE_URL` → `saas_e2e`, `S3_BUCKET=saas-e2e`, `STORAGE_CLEANUP_WORKER_ENABLED=false`,
  `FRONTEND_URL` and `NEXT_PUBLIC_API_URL` pointing at the test ports. All other settings come
  from the API's `.env` as usual (the test config never reads or prints secrets itself).
- Ports: web 3100, API 4100 (see below).

### Safety guard

`e2e/scripts/guard.mjs` runs as the first part of the test API's start command (Playwright
starts its servers before any global setup, so a setup file would be too late). It connects to
the configured test database and refuses to run unless: the database carries the `e2e-browser-test` marker, its name is not the
one in `apps/api/.env`'s `DATABASE_URL`, and `S3_BUCKET` is not the dev bucket. Same pattern as
`tests/isolated-db.ts`.

### Test data

- Every test creates its own users through the real sign-up page or API, with unique
  `@example.com` emails, so tests are independent and need no cleanup between runs.
- Invitations: the test inserts an invitation row with a known token (as
  `tests/invitation-email-proof.test.ts` does), then opens `/invitations/accept?token=…` in the
  browser as the invited user.
- The database is never truncated by tests. Rebuilding `saas_e2e` from scratch is a documented
  manual step.

### First tests

1. `auth.spec.ts`: sign up, sign out, sign in; wrong password shows an error.
2. `workspace.spec.ts`: create a workspace, land on its dashboard.
3. `project-files.spec.ts` (Phase 8 exit test): create a project; create, rename, move and
   delete folders; upload a small file, see it listed, download it (content matches), delete it.
   Includes: a long unbroken name wraps in the Move and Delete dialogs; a folder deleted by the
   owner while the member views it shows "Folder not found".
4. `invitations.spec.ts`: owner invites, invitee accepts through the token link, invitee sees
   the workspace.
5. `isolation.spec.ts`: user B opening user A's workspace, project or folder URL sees no data
   and gets the "no access" or "not found" screen.

### Commands

- `cd e2e && npm test` runs everything headless; `npm run test:ui` opens Playwright's UI.
- `e2e/README.md` covers one-time setup (database, bucket, browsers) and rebuild.

## Ports and Silo CORS (decided: A)

- **Chosen, A: separate ports (web 3100, API 4100).** Tests run while the dev servers keep
  running. `http://localhost:3100` is added to `MINIO_API_CORS_ALLOW_ORIGIN` in
  `docker-compose.yml` (a comma-separated list) and the Silo container is recreated once.
- Rejected, B: same ports (3000, 4000). No infrastructure change, but the dev servers would have
  to be stopped before every run.

## One-time operations needing owner approval

- Create database `saas_e2e` and run setup and migrations on it.
- Create bucket `saas-e2e` on Silo.
- Install `@playwright/test`, `pg` and Playwright's Chromium in `e2e/`.
- Change Silo CORS in `docker-compose.yml` and recreate the Silo container.

## Left to the builder

- Exact selectors (prefer roles and labels; add `aria-label`s only where the UI lacks them).
- Helper structure for signing up users and creating projects.
- Timeouts and retries (none on CI-less local runs beyond Playwright defaults).
