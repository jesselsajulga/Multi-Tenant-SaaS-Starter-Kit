# Browser tests (Playwright)

Real browser tests against a second API (port 4100) and web app (port 3100) that use their own
database `saas_e2e` and bucket `saas-e2e`. Your dev servers on 3000/4000 can keep running.

## One-time setup

1. Docker running (`docker compose up -d` at the repo root). `docker-compose.yml` already allows
   browser uploads to Silo from `http://localhost:3100`.
2. Create the test database and mark it (the marker is what lets tests run against it):

   ```bash
   docker compose exec postgres psql -U postgres -c "CREATE DATABASE saas_e2e"
   docker compose exec postgres psql -U postgres -c "COMMENT ON DATABASE saas_e2e IS 'e2e-browser-test'"
   cd apps/api
   DATABASE_URL="postgresql://USER:PASSWORD@localhost:5433/saas_e2e" npm run db:setup
   DATABASE_URL="postgresql://USER:PASSWORD@localhost:5433/saas_e2e" npx prisma migrate deploy
   ```

   The API's two logins come from its own settings (`TENANT_DATABASE_URL`, `SYSTEM_DATABASE_URL`);
   the tests move them onto the test database.

3. In `e2e/`, create a file named `.env` (git-ignored) with one line:

   ```
   E2E_DATABASE_URL="postgresql://USER:PASSWORD@localhost:5433/saas_e2e"
   ```

4. `cd e2e && npm install && npx playwright install chromium`

The bucket `saas-e2e` is created by the API on its first start. It is never claimed, and the
cleanup worker stays off in tests.

## Commands

- `npm test`: all tests, headless. Playwright starts and stops both servers itself.
- `npm run test:ui`: Playwright's UI for running and watching tests.
- `npm run test:guard`: unit tests for the safety guard.

## Safety guard

`scripts/guard.mjs` runs before the test API starts and refuses unless its database carries the
`e2e-browser-test` marker and neither the database nor the bucket is the one in `apps/api/.env`.

## Test data

Every test signs up its own users with unique `@example.com` emails, so runs need no cleanup.
To start from an empty database, drop it
(`docker compose exec postgres psql -U postgres -c "DROP DATABASE saas_e2e"`) and repeat step 2.
