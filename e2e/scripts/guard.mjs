// Refuses to let the browser tests run against anything but the marked e2e database and bucket.
// Runs as the first part of the test API's start command, checking the database addresses and
// S3_BUCKET that API is about to use. Prints only a reason, never a connection string.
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

// URL's own error repeats the whole address, password included.
function parse(address) {
  try {
    return new URL(address);
  } catch {
    throw new Error("A database address is not a valid URL (special characters in a password must be escaped).");
  }
}

// Puts the user and password of `loginUrl` on the database that `databaseUrl` names.
export function onDatabaseOf(loginUrl, databaseUrl) {
  if (!loginUrl || !databaseUrl) return "";
  const url = parse(databaseUrl);
  const login = parse(loginUrl);
  url.username = login.username;
  url.password = login.password;
  return url.href;
}

// The API's own settings file; empty in CI, which passes everything in the environment.
const devSettings = () => (existsSync(apiEnvFile) ? dotenv.parse(readFileSync(apiEnvFile)) : {});

// The API's two limited logins, moved onto the test database.
export function testLogins(databaseUrl) {
  const settings = { ...devSettings(), ...process.env };
  return {
    TENANT_DATABASE_URL: onDatabaseOf(settings.TENANT_DATABASE_URL, databaseUrl),
    SYSTEM_DATABASE_URL: onDatabaseOf(settings.SYSTEM_DATABASE_URL, databaseUrl),
  };
}

// The dev database name and bucket.
function devTargets() {
  const dev = devSettings();
  const devDatabase = dev.DATABASE_URL ? new URL(dev.DATABASE_URL).pathname.slice(1) : null;
  return { devDatabase, devBucket: dev.S3_BUCKET ?? null };
}

const sameDatabase = (a, b) => {
  if (!URL.canParse(a) || !URL.canParse(b)) return false;
  const [x, y] = [new URL(a), new URL(b)];
  return x.host === y.host && x.pathname === y.pathname;
};

// `loginUrls`: the other addresses the caller will connect with (the API passes its two logins).
export async function verifyTestTarget(databaseUrl, bucket, loginUrls = []) {
  if (!databaseUrl) return "Refusing to run: no test database URL (set E2E_DATABASE_URL in e2e/.env).";
  if (!loginUrls.every((url) => url && sameDatabase(url, databaseUrl))) {
    return "Refusing to run: TENANT_DATABASE_URL and SYSTEM_DATABASE_URL must be set and use the same database as the tests.";
  }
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
  const reason = await verifyTestTarget(process.env.DATABASE_URL, process.env.S3_BUCKET, [
    process.env.TENANT_DATABASE_URL,
    process.env.SYSTEM_DATABASE_URL,
  ]);
  if (reason) {
    console.error(reason);
    process.exit(1);
  }
  console.log("e2e guard: test database and bucket verified.");
}
