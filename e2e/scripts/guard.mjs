// Refuses to let the browser tests run against anything but the marked e2e database and bucket.
// Runs as the first part of the test API's start command, checking the DATABASE_URL and S3_BUCKET
// that API is about to use. Prints only a reason, never a connection string.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";

export const E2E_MARKER = "e2e-browser-test";
export const E2E_BUCKET = "saas-e2e";

const here = path.dirname(fileURLToPath(import.meta.url));
const apiEnvFile = path.join(here, "..", "..", "apps", "api", ".env");

export function checkTestTarget({ marker, database, devDatabase, bucket, devBucket }) {
  if (marker !== E2E_MARKER) {
    return `Refusing to run: database "${database}" does not carry the '${E2E_MARKER}' marker.`;
  }
  if (devDatabase && database === devDatabase) {
    return `Refusing to run: "${database}" is the dev database.`;
  }
  if (devBucket && bucket === devBucket) {
    return `Refusing to run: "${bucket}" is the dev bucket.`;
  }
  return null;
}

// The dev database name and bucket, from the API's own settings file.
function devTargets() {
  if (!existsSync(apiEnvFile)) return { devDatabase: null, devBucket: null };
  const dev = dotenv.parse(readFileSync(apiEnvFile));
  const devDatabase = dev.DATABASE_URL ? new URL(dev.DATABASE_URL).pathname.slice(1) : null;
  return { devDatabase, devBucket: dev.S3_BUCKET ?? null };
}

export async function verifyTestTarget(databaseUrl, bucket) {
  if (!databaseUrl) return "Refusing to run: no test database URL (set E2E_DATABASE_URL in e2e/.env).";
  const client = new pg.Client({ connectionString: databaseUrl });
  try {
    await client.connect();
    const { rows } = await client.query(`
      SELECT current_database() AS database,
             shobj_description(
               (SELECT oid FROM pg_database WHERE datname = current_database()), 'pg_database'
             ) AS marker`);
    return checkTestTarget({ ...rows[0], bucket, ...devTargets() });
  } catch (error) {
    return `Refusing to run: cannot check the test database (${error?.code ?? "connection failed"}).`;
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const reason = await verifyTestTarget(process.env.DATABASE_URL, process.env.S3_BUCKET);
  if (reason) {
    console.error(reason);
    process.exit(1);
  }
  console.log("e2e guard: test database and bucket verified.");
}
