import { Client } from "pg";
import { onDatabaseOf } from "./db-urls";

// Integration suites that wipe or race on tables must never touch a shared
// database. They run only when STORAGE_CLEANUP_TEST_DATABASE_URL is set, and
// then refuse unless the connected database (not the URL) carries this marker
// and is not the same cluster + database that DATABASE_URL connects to.
// Mark a disposable DB once:
//   COMMENT ON DATABASE <name> IS 'storage-cleanup-integration-test';
export const TEST_DATABASE_MARKER = "storage-cleanup-integration-test";
export const testDatabaseUrl = process.env.STORAGE_CLEANUP_TEST_DATABASE_URL;

async function databaseIdentity(connectionString: string) {
    const client = new Client({ connectionString });
    await client.connect();
    try {
        const { rows } = await client.query<{ database: string; cluster: string; marker: string | null }>(`
            SELECT
                current_database() AS database,
                (SELECT system_identifier::text FROM pg_control_system()) AS cluster,
                shobj_description(
                    (SELECT oid FROM pg_database WHERE datname = current_database()),
                    'pg_database'
                ) AS marker
        `);
        return rows[0];
    } finally {
        await client.end();
    }
}

// Verifies isolation, takes the suite lock, then points DATABASE_URL and the app's two logins
// at the test database. Call it before importing anything that imports src/db (which reads
// them once). Returns the function that releases the suite lock.
export async function useIsolatedTestDatabase(): Promise<() => Promise<void>> {
    if (!testDatabaseUrl) {
        throw new Error("STORAGE_CLEANUP_TEST_DATABASE_URL is not set");
    }

    const target = await databaseIdentity(testDatabaseUrl);
    if (target.marker !== TEST_DATABASE_MARKER) {
        throw new Error(
            `Refusing to run: database "${target.database}" is not marked '${TEST_DATABASE_MARKER}'`
        );
    }

    if (process.env.DATABASE_URL) {
        const app = await databaseIdentity(process.env.DATABASE_URL);
        if (app.cluster === target.cluster && app.database === target.database) {
            throw new Error("Refusing to run: test database is the application database");
        }
    }

    // Vitest runs files in parallel, and these suites claim, reset and wipe jobs
    // table-wide. A session advisory lock makes them take turns.
    const suiteLock = new Client({ connectionString: testDatabaseUrl });
    await suiteLock.connect();
    await suiteLock.query("SELECT pg_advisory_lock(hashtextextended('storage-integration-suites', 0))");

    process.env.DATABASE_URL = testDatabaseUrl;
    for (const name of ["TENANT_DATABASE_URL", "SYSTEM_DATABASE_URL"]) {
        process.env[name] = onDatabaseOf(process.env[name], testDatabaseUrl);
    }
    return () => suiteLock.end(); // ending the session releases the lock
}

// beforeAll timeout: a suite may wait for another to finish before it starts.
export const SUITE_LOCK_TIMEOUT_MS = 120_000;
