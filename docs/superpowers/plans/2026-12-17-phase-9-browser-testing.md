# Phase 9 Browser Testing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One command runs Playwright browser tests against a real API, web app, Postgres and Silo that can never be the developer's own.

**Architecture:** A new root package `e2e/` holds Playwright, its config and the specs. Playwright starts a second API (port 4100) and a second web dev server (port 3100, own `distDir`) pointed at database `saas_e2e` and bucket `saas-e2e`. A guard script runs before the API starts and refuses unless the database carries the e2e marker and neither the database nor the bucket is the dev one.

**Tech Stack:** `@playwright/test` (Chromium), `pg`, `dotenv`, Node's built-in test runner for the guard.

**Spec:** `docs/superpowers/specs/2026-12-17-phase-9-browser-testing-design.md`

## Global Constraints

- Ports: web `3100`, API `4100`. Dev servers on 3000/4000 keep running.
- Database `saas_e2e` on `localhost:5433`, marker `COMMENT ON DATABASE saas_e2e IS 'e2e-browser-test'`.
- Bucket `saas-e2e`; created by the API's existing `ensureStorageBucket()` on first start; never claimed.
- Test API environment: `PORT=4100`, `DATABASE_URL=<E2E_DATABASE_URL>`, `S3_BUCKET=saas-e2e`,
  `FRONTEND_URL=http://localhost:3100`, `STORAGE_CLEANUP_WORKER_ENABLED=false`, `NODE_ENV=test`
  (the existing switch that turns off rate limits, as the API tests use). Everything else from `apps/api/.env`.
- Test web environment: `PORT=3100`, `NEXT_PUBLIC_API_URL=http://localhost:4100`, `NEXT_DIST_DIR=.next-e2e`.
- `E2E_DATABASE_URL` lives in `e2e/.env` (gitignored). No code prints it or any other secret.
- Users: unique `@example.com` emails per test; tests never truncate or delete data.
- Every one-time operation on Docker, the database or Silo, and every dependency install, waits for the owner's OK.
- Commits only with the owner's OK; no co-author trailers.

## Review Focus

1. Dev servers already running on 3000/4000: the test run must start its own servers and pass, not reuse or disturb them. Pinned in Task 3 Step 6.
2. `E2E_DATABASE_URL` missing or pointing at the dev database: the run must stop before the API starts, with a message naming the problem. Pinned in Task 3 Step 1 and Step 6.
3. Browser upload from 3100 blocked by Silo CORS: the upload test must fail loudly, not hang. Pinned in Task 5 (explicit wait on "Uploaded" state with Playwright's default timeout).
4. A test leaves the browser signed in as another user: each spec uses fresh browser contexts per user. Pinned in Task 4 helper `newUser`.
5. Downloaded file content: the download must match the uploaded bytes, not just start. Pinned in Task 5 Step 1.

---

### Task 1: Configurable API port and web build folder

**Files:**
- Modify: `apps/api/src/server.ts:34-37`
- Modify: `apps/web/next.config.ts`
- Modify: `apps/web/.gitignore`

**Interfaces:**
- Produces: API listens on `Number(process.env.PORT) || 4000`; web uses `distDir: process.env.NEXT_DIST_DIR || ".next"`.

- [ ] **Step 1:** In `server.ts`, `port: Number(process.env.PORT) || 4000`.
- [ ] **Step 2:** In `next.config.ts`, add `distDir: process.env.NEXT_DIST_DIR || ".next"` (keep `output: "standalone"`). Add `/.next-e2e/` to `apps/web/.gitignore`.
- [ ] **Step 3: Verify.** `cd apps/api && npx tsc --noEmit -p .` → no output. `cd apps/web && npm run build` → "Compiled successfully". With the dev servers running, `cd apps/web && NEXT_DIST_DIR=.next-e2e PORT=3100 npx next dev` starts on 3100 without a lock error (stop it after).
- [ ] **Step 4: Commit** `chore: configurable API port and web build folder for browser tests`.

### Task 2: One-time infrastructure (owner runs or approves each line)

**Files:**
- Modify: `docker-compose.yml:21`

- [ ] **Step 1:** `MINIO_API_CORS_ALLOW_ORIGIN: "http://localhost:3000,http://localhost:3100"`.
- [ ] **Step 2 (owner OK):** `docker compose up -d minio` recreates the Silo container with the new setting; data volume is kept.
- [ ] **Step 3 (owner OK):** create the database and its marker:
  `docker compose exec postgres psql -U postgres -c "CREATE DATABASE saas_e2e"` then
  `... -c "COMMENT ON DATABASE saas_e2e IS 'e2e-browser-test'"`.
- [ ] **Step 4 (owner OK):** in `apps/api` (bash): `DATABASE_URL=<e2e url> npm run db:setup && DATABASE_URL=<e2e url> npx prisma migrate deploy`. Expected: "All migrations have been successfully applied."
- [ ] **Step 5: Commit** `chore(docker): allow browser uploads from the e2e web origin`.

### Task 3: `e2e/` package, guard and smoke test

**Files:**
- Create: `e2e/package.json`, `e2e/playwright.config.ts`, `e2e/.gitignore`, `e2e/.env.example`, `e2e/README.md`
- Create: `e2e/scripts/guard.mjs`, `e2e/scripts/guard.test.mjs`
- Create: `e2e/tests/smoke.spec.ts`

**Interfaces:**
- Produces: `checkTestTarget({ marker, database, devDatabase, bucket, devBucket }): string | null` (null = safe, else the reason) exported from `guard.mjs`; running the file directly reads `E2E_DATABASE_URL` from `e2e/.env`, queries `current_database()` and its comment (as `apps/api/tests/isolated-db.ts` does), reads the dev `DATABASE_URL` and `S3_BUCKET` from `apps/api/.env` with `dotenv.parse`, and exits 1 printing only the reason.
- Produces: npm scripts `test` (`playwright test`), `test:ui` (`playwright test --ui`), `test:guard` (`node --test scripts/`).

- [ ] **Step 1: Failing guard tests** in `guard.test.mjs`:
  - `refuses a database without the e2e marker` → reason contains `e2e-browser-test`.
  - `refuses the dev database even with the marker` (database === devDatabase) → reason contains `dev database`.
  - `refuses the dev bucket` (bucket === devBucket) → reason contains `dev bucket`.
  - `accepts the marked e2e database and bucket` → `null`.
- [ ] **Step 2:** `cd e2e && npm run test:guard` → 4 failing (module missing).
- [ ] **Step 3 (owner OK for install):** `package.json` with devDependencies `@playwright/test`, `pg`, `dotenv`; `npm install`; `npx playwright install chromium`.
- [ ] **Step 4:** Implement `guard.mjs`. Then `playwright.config.ts`: loads `e2e/.env`; `testDir: "tests"`; `use.baseURL: "http://localhost:3100"`; Chromium only; `webServer` array:
  - API: `cwd: "../apps/api"`, `command: "node ../../e2e/scripts/guard.mjs && npx tsx src/server.ts"`, `url: "http://localhost:4100/health"`, env per Global Constraints, `reuseExistingServer: false`.
  - Web: `cwd: "../apps/web"`, `command: "npx next dev"`, `url: "http://localhost:3100"`, env per Global Constraints, `reuseExistingServer: false`, `timeout: 180_000`.
  Check with ctx7 (`/microsoft/playwright`) whether `webServer.env` merges with `process.env`; if not, spread `process.env` in.
  `.gitignore`: `node_modules/`, `.env`, `test-results/`, `playwright-report/`. `.env.example`: `E2E_DATABASE_URL="postgresql://USER:PASSWORD@localhost:5433/saas_e2e"`.
- [ ] **Step 5:** `npm run test:guard` → 4 pass. `smoke.spec.ts`: `home page loads` → `page.goto("/")`, expect a 200 response.
- [ ] **Step 6: Verify.** With dev servers running: `npm test` → smoke passes. Temporarily set `E2E_DATABASE_URL` to the dev database: `npm test` fails before tests with the guard's "dev database" reason. Restore.
- [ ] **Step 7:** `README.md`: one-time setup (Task 2), `e2e/.env`, commands, rebuilding `saas_e2e` (drop, Task 2 Steps 3-4).
- [ ] **Step 8: Commit** `test(e2e): Playwright package with database and bucket guard`.

### Task 4: Helpers, sign-up and workspace tests

**Files:**
- Create: `e2e/tests/helpers.ts`, `e2e/tests/auth.spec.ts`, `e2e/tests/workspace.spec.ts`

**Interfaces:**
- Produces: `uniqueEmail(prefix: string): string`; `newUser(browser: Browser, prefix: string): Promise<{ page: Page; email: string; password: string }>` (fresh context, signs up through `/signup`, lands signed in); `createWorkspace(page: Page, name: string): Promise<string>` (returns organization id from the URL); `createProject(page: Page, orgId: string, name: string): Promise<string>`.

- [ ] **Step 1:** `auth.spec.ts`: `sign up, sign out, sign in` (lands on the signed-in home after each); `wrong password shows an error` (error text visible, still on `/login`).
- [ ] **Step 2:** `workspace.spec.ts`: `create a workspace and land on it` (URL matches `/organizations/<uuid>`, name visible).
- [ ] **Step 3:** Write helpers with role and label selectors (`getByLabel("Email")`, `getByRole("button", …)`); add an `aria-label` in the app only where none exists.
- [ ] **Step 4:** `npm test` → all pass. **Step 5: Commit** `test(e2e): sign-up, sign-in and workspace flows`.

### Task 5: Project files (Phase 8 exit test)

**Files:**
- Create: `e2e/tests/project-files.spec.ts`, `e2e/fixtures/hello.txt` (content `hello e2e`)

- [ ] **Step 1:** Tests:
  - `folders: create, rename, move, delete` → after each action the folder list and breadcrumbs show the new state; move target picked from the Move dialog list.
  - `files: upload, download, delete` → upload `hello.txt`; wait for it in the list; `page.waitForEvent("download")` then read the file: content equals `hello e2e`; delete; list shows the empty state `This folder is empty`.
  - `long names wrap in Move and Delete dialogs` → folder named 120 × `a`; open Move and Delete; dialog's bounding box width ≤ viewport width and title box right edge ≤ dialog right edge.
- [ ] **Step 2:** `npm test -- project-files` → all pass (the app already implements these; a failure is a real bug: stop and report it).
- [ ] **Step 3: Commit** `test(e2e): project files flows (Phase 8 exit test)`.

### Task 6: Invitations

**Files:**
- Create: `e2e/tests/db.ts`, `e2e/tests/invitations.spec.ts`

**Interfaces:**
- Produces: `createInvitation({ organizationId, email, inviterEmail }): Promise<string>` in `db.ts` (inserts a PENDING `OrganizationInvitation` with a random token's SHA-256 as `tokenHash`, role `MEMBER`, expiry +1 day, inviter looked up by email; returns the raw token; uses `E2E_DATABASE_URL`, and refuses unless `checkTestTarget` passes). `inviteAndAccept(owner, member, orgId): Promise<void>` in `helpers.ts`.

- [ ] **Step 1:** `owner invites, invitee accepts through the link` → invitee opens `/invitations/accept?token=…`, accepts, lands in the workspace, sees its name.
- [ ] **Step 2:** `a different account cannot use the link` → error shown, not a member.
- [ ] **Step 3:** In `project-files.spec.ts`: `folder deleted while a member views it shows Folder not found` → `inviteAndAccept`, member opens the folder, owner deletes it, member reloads → text `Folder not found` and link `Back to project root`.
- [ ] **Step 4:** `npm test -- invitations project-files` → pass. **Step 5: Commit** `test(e2e): invitation accept by link, folder deleted mid-view`.

### Task 7: Isolation and roadmap

**Files:**
- Create: `e2e/tests/isolation.spec.ts`
- Modify: `ROADMAP.md` (Phase 8 exit test, Phase 9 items), `CLAUDE.md` (sections 1, 2, 9: `e2e/`, ports 3100/4100, `PORT`, `NEXT_DIST_DIR`, `E2E_DATABASE_URL`)

- [ ] **Step 1:** Tests: user B opening user A's workspace URL, project URL and `?folder=` URL sees no names or files of A's and gets the no-access or not-found screen.
- [ ] **Step 2:** `npm test` → whole suite passes twice in a row (second run proves tests need no cleanup).
- [ ] **Step 3:** Roadmap: tick Phase 8 exit test and Phase 9 harness, flows and isolation items with the test names; CI stays `[ ]`. Update "You are here".
- [ ] **Step 4: Commit** `test(e2e): tenant isolation in the browser; docs`.
