import "dotenv/config";
import { prisma } from "../src/db";
import { requeueFailedStorageCleanupJobs } from "../src/workers/storage-cleanup.worker";

// Acts on the database in SYSTEM_DATABASE_URL; overriding DATABASE_URL does not change that.
// Usage: npx tsx scripts/requeue-storage-cleanup-jobs.ts --all | <jobId> [jobId...]
async function main() {
    const args = process.argv.slice(2);
    if (args.length === 0) {
        console.error("Pass --all or one or more FAILED job ids.");
        process.exitCode = 1;
        return;
    }

    const count = await requeueFailedStorageCleanupJobs(args[0] === "--all" ? undefined : args);
    console.log(`Requeued ${count} FAILED storage cleanup job(s).`);
}

main()
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
