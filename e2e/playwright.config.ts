import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";
import dotenv from "dotenv";
import { E2E_BUCKET, testLogins } from "./scripts/guard.mjs";
import { VOYAGE_STUB_PORT } from "./scripts/voyage-stub.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(here, ".env"), quiet: true });

const WEB_URL = "http://localhost:3100";
const API_URL = "http://localhost:4100";

// Also used by the document worker that search.spec.ts starts.
export const apiEnv = {
  ...process.env,
  PORT: "4100",
  DATABASE_URL: process.env.E2E_DATABASE_URL ?? "",
  ...testLogins(process.env.E2E_DATABASE_URL),
  S3_BUCKET: E2E_BUCKET,
  FRONTEND_URL: WEB_URL,
  STORAGE_CLEANUP_WORKER_ENABLED: "false",
  // Mailpit (docker-compose.yml): the email test reads invitations from it.
  SMTP_HOST: "localhost",
  SMTP_PORT: "1025",
  // The switch the API tests use: rate limits off, since every test signs up new users.
  NODE_ENV: "test",
  // A stand-in for Voyage AI: nothing leaves this computer.
  AI_ENABLED: "true",
  VOYAGE_API_URL: `http://127.0.0.1:${VOYAGE_STUB_PORT}/v1`,
  VOYAGE_API_KEY: "fake-key",
} as Record<string, string>;

export default defineConfig({
  testDir: "tests",
  // The web server is `next dev`: the first visit to each page compiles it, which can take seconds.
  expect: { timeout: 15_000 },
  // Some tests sign up three users through the UI.
  timeout: 90_000,
  use: { baseURL: WEB_URL, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      name: "Voyage stub",
      command: "node scripts/voyage-stub.mjs",
      url: `http://127.0.0.1:${VOYAGE_STUB_PORT}/health`,
      reuseExistingServer: false,
    },
    {
      name: "API",
      cwd: path.join(here, "..", "apps", "api"),
      // The guard checks this API's database and bucket before it starts.
      command: "node ../../e2e/scripts/guard.mjs && npx tsx src/server.ts",
      url: `${API_URL}/health`,
      reuseExistingServer: false,
      stdout: "ignore",
      env: apiEnv,
    },
    {
      name: "Web",
      cwd: path.join(here, "..", "apps", "web"),
      command: "npm run dev",
      url: WEB_URL,
      reuseExistingServer: false,
      timeout: 180_000,
      env: {
        ...process.env,
        PORT: "3100",
        NEXT_PUBLIC_API_URL: API_URL,
        NEXT_DIST_DIR: ".next-e2e",
      } as Record<string, string>,
    },
  ],
});
