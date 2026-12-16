import { parseArgs } from "node:util";
import { storageBucket, storageEndpointHost } from "./client";
import { BUCKET_OWNER_KEY, claimBucketOwner, readBucketOwner } from "./service";
import { errorDiagnostics, safeToken, type ErrorDiagnostics } from "./safe-error";
import { databaseIdentity, IncompleteIdentityError, isOwnedBy, parseOwnerMarker } from "../workers/storage-cleanup.worker";

export type ClaimOutcome = "claimed" | "already-owned";

// Thrown for every refusal. Its message is written here and safe to print;
// nothing has been written when it is thrown.
export class ClaimRefused extends Error {}

type Stage = "database" | "storage-read" | "storage-write";

const STAGE_MESSAGE: Record<Stage, string> = {
    database: "Could not read the database identity. Nothing was written.",
    "storage-read": `Could not read ${BUCKET_OWNER_KEY} from storage. Nothing was written.`,
    "storage-write": `Could not write ${BUCKET_OWNER_KEY}. The write may or may not have landed: check whether the marker exists before retrying.`,
};

// A database, Prisma, AWS SDK or Silo failure. Driver and SDK messages can carry
// connection strings, access keys, headers or signed URLs, so the original error
// is never kept: only its stage and short identifiers that pass safeToken.
export class ClaimFailed extends Error {
    constructor(
        readonly stage: Stage,
        readonly diagnostics: ErrorDiagnostics
    ) {
        super(STAGE_MESSAGE[stage]);
    }
}

async function stage<T>(name: Stage, run: () => Promise<T>): Promise<T> {
    try {
        return await run();
    } catch (error) {
        if (error instanceof IncompleteIdentityError) throw new ClaimRefused(error.message);
        throw new ClaimFailed(name, errorDiagnostics(error));
    }
}

// The only text the CLI prints for a failure.
export function describeClaimFailure(error: unknown): string {
    if (error instanceof ClaimRefused) return `Refused: ${error.message}`;
    const failed = error instanceof ClaimFailed;
    const detail = Object.entries(failed ? error.diagnostics : errorDiagnostics(error))
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => `${key}=${value}`)
        .join(", ");
    const suffix = detail ? ` (${detail})` : "";
    return failed
        ? `Failed [${error.stage}]: ${error.message}${suffix}`
        : `Failed: unexpected error${suffix}. Check whether ${BUCKET_OWNER_KEY} exists before retrying.`;
}

const USAGE = "Usage: npx tsx scripts/claim-storage-bucket.ts --bucket <bucket> --database <database>";

function parseClaimArgs(argv: string[]): { bucket: string; database: string } {
    let values: { bucket?: string; database?: string };
    try {
        ({ values } = parseArgs({
            args: argv,
            options: { bucket: { type: "string" }, database: { type: "string" } },
            strict: true,
            allowPositionals: false,
        }));
    } catch (error) {
        throw new ClaimRefused(`${(error as Error).message}\n${USAGE}`);
    }
    const bucket = values.bucket?.trim();
    const database = values.database?.trim();
    if (!bucket || !database) throw new ClaimRefused(`Both --bucket and --database are required.\n${USAGE}`);
    return { bucket, database };
}

// Marks the configured bucket as owned by the live database, which is what lets
// the reconciler run. Every check happens before the single create-only write.
export async function claimStorageBucket(argv: string[], log: (line: string) => void = console.log): Promise<ClaimOutcome> {
    const expected = parseClaimArgs(argv);

    if (expected.bucket !== storageBucket) {
        throw new ClaimRefused(`--bucket "${expected.bucket}" does not match the configured bucket "${storageBucket}".`);
    }
    const identity = await stage("database", () => databaseIdentity());
    if (expected.database !== identity.database) {
        throw new ClaimRefused(`--database "${expected.database}" does not match the connected database "${identity.database}".`);
    }

    log(`Storage endpoint: ${storageEndpointHost}`);
    log(`Bucket:           ${storageBucket}`);
    log(`Database:         ${identity.database}`);
    log(`Cluster ID:       ${identity.cluster}`);
    log(`Database OID:     ${identity.databaseOid}`);

    // Read first: any object at the key blocks the claim, whatever it contains.
    const existing = await stage("storage-read", () => readBucketOwner());
    if (existing !== null) {
        const owner = parseOwnerMarker(existing);
        if (isOwnedBy(owner, identity)) {
            log("Already owned by this database; nothing written.");
            return "already-owned";
        }
        if (!owner || !owner.database) {
            throw new ClaimRefused(
                `${BUCKET_OWNER_KEY} already exists but is unreadable or malformed; it was not modified. ` +
                    "Inspect it, and delete it by hand only if no other database uses this bucket."
            );
        }
        // Marker contents are untrusted text: print only plain identifiers.
        const shown = (value: unknown) => safeToken(value) ?? "<unprintable>";
        throw new ClaimRefused(
            `Bucket "${storageBucket}" is already claimed by database "${shown(owner.database)}" ` +
                `(cluster ${shown(owner.cluster)}, OID ${shown(owner.databaseOid)}); the marker was not modified.`
        );
    }

    // Defense in depth: create-only, in case a marker appeared since the read.
    if (!(await stage("storage-write", () => claimBucketOwner(JSON.stringify(identity))))) {
        throw new ClaimRefused(`${BUCKET_OWNER_KEY} was created by someone else just now; it was not modified. Re-run to inspect it.`);
    }
    log(`Bucket "${storageBucket}" is now owned by database "${identity.database}".`);
    return "claimed";
}
