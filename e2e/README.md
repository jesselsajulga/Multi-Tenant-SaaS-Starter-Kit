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
   ```

3. Point the browser tests at `saas_e2e`, and apply the migrations to it. Never run either against
   the dev database.
4. `cd e2e && npm install && npx playwright install chromium`

The bucket `saas-e2e` is created by the API on its first start. It is never claimed, and the
cleanup worker stays off in tests.

After pulling new migrations, apply them to `saas_e2e` again (step 3).

Document search runs against `scripts/voyage-stub.mjs` (port 4199), never Voyage AI itself.
`search.spec.ts` starts and stops the document worker.

## Commands

- `npm test`: all tests, headless. Playwright starts and stops both servers itself.
- `npm run test:ui`: Playwright's UI for running and watching tests.
- `npm run test:guard`: unit tests for the safety guard and the Voyage stub.

## Safety guard

`scripts/guard.mjs` runs before the test API starts and refuses unless its database carries the
`e2e-browser-test` marker and neither the database nor the bucket is the dev one.

## Test data

Every test signs up its own users with unique `@example.com` emails, so runs need no cleanup.
To start from an empty database, drop it
(`docker compose exec postgres psql -U postgres -c "DROP DATABASE saas_e2e"`) and repeat steps 2 and 3.
