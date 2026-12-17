# CI: browser tests, web lint and web unit tests (short design)

## Why
Every push and pull request to `main` should catch a broken page, a tenant leak in the
browser, or a lint error before it lands. Today CI builds both apps and runs only the API tests.

## Goals
- Browser tests (`e2e/`) run in CI against throwaway Postgres and Silo.
- Web lint blocks on errors (warnings allowed); web unit tests (`src/lib/*.test.mjs`) run.
- CI uses Node 24, like local development.

## Non-goals
- Building or running the Dockerfiles (separate roadmap item).
- Deploying anything.

## Anti-goals
- CI must never reach a developer database or a real bucket; the e2e guard stays in force.

## Approaches
- **Separate `e2e` job in `ci.yml`, beside the existing job (chosen).** Runs in parallel, its
  own services, fails independently. Costs a second runner.
- Steps added to the existing job: one runner, but slower and one failure hides the other.
- Separate workflow on manual or nightly trigger: cheapest, but does not gate pull requests.

## Design
- Existing `build-and-test` job: Node 24; add `npm run lint` and
  `node --test src/lib/*.test.mjs` in `apps/web`.
- New `e2e` job (Node 24):
  - Postgres 15 service; create database `saas_e2e`, run
    `COMMENT ON DATABASE saas_e2e IS 'e2e-browser-test'`, create `app_user`, `prisma migrate deploy`.
  - Silo started with `docker run` (service containers cannot pass `server /data`), same image
    tag as `docker-compose.yml`, CORS origin `http://localhost:3100`, throwaway credentials.
  - API env: fake Stripe/Google values as in the existing job; `S3_*` pointing at that Silo.
  - `E2E_DATABASE_URL` set in the job env (no `e2e/.env` in CI; dotenv does not override it).
  - Cache `~/.cache/ms-playwright`; `npx playwright install --with-deps chromium`.
  - `npm test` in `e2e/`; upload `playwright-report/` and `test-results/` when it fails.
- Expected run time: about 6-8 minutes (installs, cold Next dev compiles, about 2 minutes of tests).

## Left to the builder
- Exact cache keys and step names; health-wait loop for Silo.
