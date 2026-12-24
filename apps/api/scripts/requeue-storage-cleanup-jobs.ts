import "dotenv/config";
import { parseArgs } from "node:util";
import { prisma } from "../src/db";
import { safeErrorSummary } from "../src/storage/safe-error";
import { databaseIdentity, requeueFailedStorageCleanupJobs } from "../src/workers/storage-cleanup.worker";

const USAGE = "Usage: npx tsx scripts/requeue-storage-cleanup-jobs.ts --database <database> (--all | <jobId> [jobId...])";

function readArgs() {
    try {
        const { values, positionals: ids } = parseArgs({
            allowPositionals: true,
            options: { all: { type: "boolean" }, database: { type: "string" } },
        });
        // Exactly one of --all or job ids.
        return values.database && Boolean(values.all) !== ids.length > 0 ? { database: values.database, ids } : null;
    } catch {
        return null;
    }
}

// Acts on the database in SYSTEM_DATABASE_URL. Its name must be given, so that a forgotten
// setting cannot requeue another database's jobs.
async function main() {
    const args = readArgs();
    if (!args) throw USAGE;

    const { database } = await databaseIdentity();
    if (database !== args.database) {
        throw `Refused: connected to "${database}", not "${args.database}". Nothing was changed.`;
    }

    const count = await requeueFailedStorageCleanupJobs(args.ids.length > 0 ? args.ids : undefined);
    console.log(`Requeued ${count} FAILED storage cleanup job(s) in ${database}.`);
}

main()
    .catch((error) => {
        // Strings are the refusals above; anything else may quote connection details.
        console.error(typeof error === "string" ? error : safeErrorSummary(error));
        process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
