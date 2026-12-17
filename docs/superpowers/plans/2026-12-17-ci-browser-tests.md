# CI browser tests Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** CI runs web lint, web unit tests and the Playwright browser tests on every push and PR to `main`.

**Architecture:** One workflow file, `.github/workflows/ci.yml`. The existing job gains web checks and
Node 24; a new parallel `e2e` job brings up its own Postgres (service) and Silo (`docker run`).

**Tech Stack:** GitHub Actions, Postgres 15, Silo (`docker.io/pgsty/silo:RELEASE.2026-12-07T07-00-00Z`), Playwright, Node 24.

**Spec:** `docs/superpowers/specs/2026-12-17-ci-browser-tests-design.md`

## Global Constraints
- CI never reaches a developer database or real bucket; `e2e/scripts/guard.mjs` stays in the API start command.
- e2e database name `saas_e2e`, marker `COMMENT ON DATABASE saas_e2e IS 'e2e-browser-test'`, bucket `saas-e2e` (set by the Playwright config).
- Lint blocks on errors only.
- No secrets in the workflow: every credential is a throwaway CI value.

## Review Focus
- Silo not ready when the API starts: the API's `ensureStorageBucket()` fails; wait on `/minio/health/live` first.
- Presigned upload URLs are signed for `S3_ENDPOINT`; the browser runs on the runner, so it must be `http://localhost:9000`.
- Silo CORS must allow `http://localhost:3100` or uploads fail after 15 s with no CORS message.
- `e2e/.env` does not exist in CI; `E2E_DATABASE_URL` must come from the job env.
- The guard reads dev names from `apps/api/.env`, which CI lacks; it must still refuse unmarked databases (covered by `guard.test.mjs`).

---

### Task 1: Web checks and Node 24 in the existing job

**Files:** Modify `.github/workflows/ci.yml`

- [ ] **Step 1:** `node-version: 24`; after "Build Web" add steps `npm run lint` and `node --test src/lib/*.test.mjs` (working-directory `./apps/web`).
- [ ] **Step 2:** Local check. Run in `apps/web`: `npm run lint` → `0 errors`; `node --test src/lib/*.test.mjs` → `fail 0`.

### Task 2: `e2e` job

**Files:** Modify `.github/workflows/ci.yml`; `ROADMAP.md`; `CLAUDE.md` (CI section)

- [ ] **Step 1:** Job `e2e`, `timeout-minutes: 30`, Postgres 15 service with `POSTGRES_DB: saas_e2e`.
  Job env: `DATABASE_URL` = `E2E_DATABASE_URL` = `postgresql://root:rootpassword@localhost:5432/saas_e2e?schema=public`,
  fake `STRIPE_*`/`GOOGLE_*`, `S3_ENDPOINT: http://localhost:9000`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_FORCE_PATH_STYLE: "true"`.
- [ ] **Step 2:** Steps: checkout; Node 24 with npm cache over the three lockfiles; `npm ci` in `apps/api`, `apps/web`, `e2e`;
  mark the database and create `app_user` (psql); `prisma generate` + `prisma migrate deploy`; `docker run -d` Silo with
  `MINIO_ROOT_USER/PASSWORD` = the `S3_*` keys and `MINIO_API_CORS_ALLOW_ORIGIN: http://localhost:3100`, then wait for
  `/minio/health/live`; cache `~/.cache/ms-playwright` keyed on `e2e/package-lock.json`; `npx playwright install --with-deps chromium`;
  `npm run test:guard` and `npm test` in `e2e`; on failure upload `e2e/playwright-report` and `e2e/test-results`.
- [ ] **Step 3:** Local check: the workflow parses as YAML; the guard tests pass (`npm run test:guard` → `fail 0`).
- [ ] **Step 4:** Real check needs a push (owner approval): both jobs green on GitHub.
- [ ] **Step 5:** Roadmap: tick "Run in CI" (Phase 9) and "CI: lint and test the web app", "Align Node versions" (Phase 1) only after Step 4. CLAUDE.md CI section: one line on the e2e job's isolation.
