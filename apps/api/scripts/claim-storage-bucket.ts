import "dotenv/config";

// Usage: npx tsx scripts/claim-storage-bucket.ts --bucket <bucket> --database <database>
// Marks the configured bucket as owned by the database in SYSTEM_DATABASE_URL, which lets
// the storage reconciler run against it. Run it only when no other database uses
// this bucket. Never overwrites an existing marker: to move ownership, delete the
// marker by hand first. Both flags must match the live configuration.
//
// Modules load inside the try so that even configuration errors at import time are
// reported through describeClaimFailure, which never prints raw error text.
async function main() {
    let disconnect: (() => Promise<void>) | undefined;
    let describe: ((error: unknown) => string) | undefined;
    try {
        const { prisma } = await import("../src/db.js");
        disconnect = () => prisma.$disconnect();
        const claim = await import("../src/storage/claim-bucket.js");
        describe = claim.describeClaimFailure;
        await claim.claimStorageBucket(process.argv.slice(2));
    } catch (error) {
        console.error(describe ? describe(error) : "Failed: could not load the database or storage configuration. Nothing was written.");
        process.exitCode = 1;
    } finally {
        await disconnect?.().catch(() => {});
    }
}

main();
