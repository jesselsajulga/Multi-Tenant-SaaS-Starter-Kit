import { beforeEach, describe, expect, it, vi } from "vitest";

// Storage, database and configuration are all mocked: nothing here touches Silo or Postgres.
const { identityQuery, readBucketOwner, claimBucketOwner } = vi.hoisted(() => ({
    identityQuery: vi.fn(),
    readBucketOwner: vi.fn(),
    claimBucketOwner: vi.fn(),
}));

vi.mock("../src/db", () => ({ prisma: { $queryRaw: identityQuery } }));
vi.mock("../src/storage/client", () => ({ storageBucket: "saas-files", storageEndpointHost: "localhost:9000" }));
vi.mock("../src/storage/service", () => ({
    BUCKET_OWNER_KEY: ".storage-owner.json",
    readBucketOwner,
    claimBucketOwner,
    deleteStoredObject: vi.fn(),
    listStoredObjects: vi.fn(),
}));

import { ClaimFailed, ClaimRefused, claimStorageBucket, describeClaimFailure } from "../src/storage/claim-bucket";

const SELF = { cluster: "7400000000000000001", database: "saas_starter", databaseOid: "16384" };
const ARGS = ["--bucket", "saas-files", "--database", "saas_starter"];

let lines: string[];
const log = (line: string) => lines.push(line);
const claim = (argv = ARGS) => claimStorageBucket(argv, log);

beforeEach(() => {
    lines = [];
    identityQuery.mockReset().mockResolvedValue([SELF]);
    readBucketOwner.mockReset().mockResolvedValue(null);
    claimBucketOwner.mockReset().mockResolvedValue(true);
});

const nothingTouched = () => {
    expect(readBucketOwner).not.toHaveBeenCalled();
    expect(claimBucketOwner).not.toHaveBeenCalled();
};

describe("claimStorageBucket: arguments", () => {
    it.each([
        ["no arguments", []],
        ["missing --database", ["--bucket", "saas-files"]],
        ["missing --bucket", ["--database", "saas_starter"]],
        ["an empty value", ["--bucket", " ", "--database", "saas_starter"]],
        ["a flag with no value", ["--bucket", "--database", "saas_starter"]],
        ["an unknown flag", [...ARGS, "--force"]],
        ["a positional argument", [...ARGS, "extra"]],
    ])("refuses %s before touching the database or storage", async (_case, argv) => {
        await expect(claim(argv)).rejects.toBeInstanceOf(ClaimRefused);
        expect(identityQuery).not.toHaveBeenCalled();
        nothingTouched();
    });

    it("refuses a bucket other than the configured one before connecting anywhere", async () => {
        await expect(claim(["--bucket", "prod-files", "--database", "saas_starter"])).rejects.toThrow(
            'does not match the configured bucket "saas-files"'
        );
        expect(identityQuery).not.toHaveBeenCalled();
        nothingTouched();
    });

    it("refuses a database other than the connected one before touching storage", async () => {
        await expect(claim(["--bucket", "saas-files", "--database", "saas_starter_worker_test"])).rejects.toThrow(
            'does not match the connected database "saas_starter"'
        );
        nothingTouched();
    });
});

describe("claimStorageBucket: database identity", () => {
    it.each([
        ["cluster", { ...SELF, cluster: null }],
        ["databaseOid", { ...SELF, databaseOid: "" }],
        ["database", { ...SELF, database: "  " }],
    ])("refuses when %s is missing or empty", async (field, identity) => {
        identityQuery.mockResolvedValueOnce([identity]);

        await expect(claim()).rejects.toThrow(`"${field}" is missing or empty`);
        nothingTouched();
    });

    it("refuses when the identity query returns no row", async () => {
        identityQuery.mockResolvedValueOnce([]);

        await expect(claim()).rejects.toThrow("Database identity is incomplete");
        nothingTouched();
    });

    it("stops on a database failure without touching storage", async () => {
        identityQuery.mockRejectedValueOnce(new Error("connection refused"));

        await expect(claim()).rejects.toMatchObject({ stage: "database" });
        nothingTouched();
    });
});

describe("claimStorageBucket: existing markers", () => {
    it("reports, without writing, when this database already owns the bucket", async () => {
        readBucketOwner.mockResolvedValueOnce(JSON.stringify(SELF));

        expect(await claim()).toBe("already-owned");
        expect(claimBucketOwner).not.toHaveBeenCalled();
    });

    it.each([
        ["another database", { ...SELF, database: "saas_starter_worker_test", databaseOid: "16999" }],
        ["a restored copy (same name, new OID)", { ...SELF, databaseOid: "99999" }],
        ["another cluster", { ...SELF, cluster: "1" }],
    ])("refuses a marker naming %s and leaves it alone", async (_case, owner) => {
        readBucketOwner.mockResolvedValueOnce(JSON.stringify(owner));

        await expect(claim()).rejects.toThrow(`already claimed by database "${owner.database}"`);
        expect(claimBucketOwner).not.toHaveBeenCalled();
    });

    it.each([
        ["invalid JSON", "{not json"],
        ["an empty body", ""],
        ["JSON null", "null"],
        ["a JSON array", "[]"],
        ["an object without identity", "{}"],
    ])("refuses a malformed marker (%s) with a clear error and leaves it alone", async (_case, raw) => {
        readBucketOwner.mockResolvedValueOnce(raw);

        await expect(claim()).rejects.toThrow("already exists but is unreadable or malformed; it was not modified");
        expect(claimBucketOwner).not.toHaveBeenCalled();
    });

    it("stops when the marker cannot be read, without writing", async () => {
        readBucketOwner.mockRejectedValueOnce(new Error("AccessDenied"));

        await expect(claim()).rejects.toMatchObject({ stage: "storage-read" });
        expect(claimBucketOwner).not.toHaveBeenCalled();
    });
});

describe("claimStorageBucket: writing", () => {
    it("shows the sanitized target, then writes exactly the live identity once", async () => {
        expect(await claim()).toBe("claimed");

        expect(lines.slice(0, 5)).toEqual([
            "Storage endpoint: localhost:9000",
            "Bucket:           saas-files",
            "Database:         saas_starter",
            "Cluster ID:       7400000000000000001",
            "Database OID:     16384",
        ]);
        expect(readBucketOwner.mock.invocationCallOrder[0]).toBeLessThan(claimBucketOwner.mock.invocationCallOrder[0]);
        expect(claimBucketOwner).toHaveBeenCalledTimes(1);
        expect(JSON.parse(claimBucketOwner.mock.calls[0][0])).toEqual(SELF);
    });

    it("refuses when the conditional write finds a marker created after the read", async () => {
        claimBucketOwner.mockResolvedValueOnce(false);

        await expect(claim()).rejects.toThrow("was created by someone else just now; it was not modified");
    });

    it("stops on a storage write failure", async () => {
        claimBucketOwner.mockRejectedValueOnce(new Error("SlowDown"));

        await expect(claim()).rejects.toMatchObject({ stage: "storage-write" });
        expect(claimBucketOwner).toHaveBeenCalledTimes(1);
    });
});

// ---- Error output: never raw driver/SDK text ----

const SECRETS = [
    "hunter2",
    "postgres://",
    "postgresql://",
    "admin:",
    "db.internal",
    "AKIAFAKEACCESSKEY01",
    "wJalrXUtnFAKESECRETKEY",
    "X-Amz-Signature",
    "X-Amz-Credential",
    "Authorization",
    "AWS4-HMAC-SHA256",
    "deadbeef",
];

function prismaInitError() {
    return Object.assign(
        new Error("Can't reach database server at `postgresql://admin:hunter2@db.internal:5432/saas_starter?sslmode=require`"),
        { name: "PrismaClientInitializationError", errorCode: "P1001", clientVersion: "7.0.0" }
    );
}

function pgAuthError() {
    return Object.assign(new Error('password authentication failed for user "admin" (postgres://admin:hunter2@db.internal)'), {
        name: "error",
        code: "28P01",
        detail: "Connection matched pg_hba.conf line 99: host all all 0.0.0.0/0 md5 hunter2",
    });
}

function awsSignatureError() {
    return Object.assign(
        new Error(
            "The request signature we calculated does not match. StringToSign: AWS4-HMAC-SHA256 Credential=AKIAFAKEACCESSKEY01/20261215/us-east-1/s3 " +
                "secret=wJalrXUtnFAKESECRETKEY"
        ),
        {
            name: "SignatureDoesNotMatch",
            Code: "SignatureDoesNotMatch",
            $fault: "client",
            $metadata: { httpStatusCode: 403, requestId: "deadbeef" },
            $response: { headers: { Authorization: "AWS4-HMAC-SHA256 Credential=AKIAFAKEACCESSKEY01 Signature=deadbeef" } },
        }
    );
}

function siloSignedUrlError() {
    return Object.assign(
        new Error(
            "Access Denied for http://admin:hunter2@silo.local:9000/saas-files/.storage-owner.json?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAFAKEACCESSKEY01&X-Amz-Signature=deadbeef"
        ),
        { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }
    );
}

const expectNoSecrets = (text: string) => {
    for (const secret of SECRETS) expect(text).not.toContain(secret);
};

describe("claim failures are reported without raw error text", () => {
    it.each([
        ["Prisma cannot reach the database", "database", prismaInitError, "Failed [database]", "code=P1001"],
        ["Postgres rejects the password", "database", pgAuthError, "Failed [database]", "code=28P01"],
    ])("%s", async (_case, stage, make, heading, code) => {
        identityQuery.mockRejectedValueOnce(make());

        const error = await claim().catch((e) => e);
        const text = describeClaimFailure(error);

        expect(error).toBeInstanceOf(ClaimFailed);
        expect(error).toMatchObject({ stage });
        expect(text).toContain(heading);
        expect(text).toContain(code);
        expectNoSecrets(text);
        expectNoSecrets(error.message);
        expectNoSecrets(JSON.stringify(error));
        expect(error.cause).toBeUndefined(); // the original error is not kept
        nothingTouched();
    });

    it("an AWS signature failure while reading the marker", async () => {
        readBucketOwner.mockRejectedValueOnce(awsSignatureError());

        const error = await claim().catch((e) => e);
        const text = describeClaimFailure(error);

        expect(text).toBe(
            "Failed [storage-read]: Could not read .storage-owner.json from storage. Nothing was written. " +
                "(name=SignatureDoesNotMatch, code=SignatureDoesNotMatch, status=403)"
        );
        expectNoSecrets(text);
        expectNoSecrets(JSON.stringify(error));
        expect(claimBucketOwner).not.toHaveBeenCalled();
    });

    it("a Silo access failure on the create-only write warns that the outcome is unknown", async () => {
        claimBucketOwner.mockRejectedValueOnce(siloSignedUrlError());

        const text = describeClaimFailure(await claim().catch((e) => e));

        expect(text).toContain("Failed [storage-write]");
        expect(text).toContain("check whether the marker exists before retrying");
        expect(text).toContain("name=AccessDenied, status=403");
        expectNoSecrets(text);
    });

    it("drops identifiers that look like free text, even in name or code", async () => {
        identityQuery.mockRejectedValueOnce(
            Object.assign(new Error("x"), { name: "postgres://admin:hunter2@db.internal", code: "Credential=AKIAFAKEACCESSKEY01" })
        );

        const text = describeClaimFailure(await claim().catch((e) => e));

        expect(text).toBe("Failed [database]: Could not read the database identity. Nothing was written.");
    });

    it("an unexpected non-claim error prints only safe identifiers", () => {
        expect(describeClaimFailure(prismaInitError())).toBe(
            "Failed: unexpected error (name=PrismaClientInitializationError, code=P1001). Check whether .storage-owner.json exists before retrying."
        );
        const text = describeClaimFailure("postgresql://admin:hunter2@db.internal:5432/x");
        expect(text).toBe("Failed: unexpected error. Check whether .storage-owner.json exists before retrying.");
    });

    it("an incomplete identity is still a readable refusal, not a generic failure", async () => {
        identityQuery.mockResolvedValueOnce([{ ...SELF, cluster: "" }]);

        expect(describeClaimFailure(await claim().catch((e) => e))).toBe(
            'Refused: Database identity is incomplete: "cluster" is missing or empty'
        );
    });

    it("a foreign marker carrying secret-looking text is not echoed", async () => {
        readBucketOwner.mockResolvedValueOnce(
            JSON.stringify({ database: "postgres://admin:hunter2@db.internal/x", cluster: "1", databaseOid: "AKIAFAKEACCESSKEY01 x" })
        );

        const text = describeClaimFailure(await claim().catch((e) => e));

        expect(text).toContain('already claimed by database "<unprintable>" (cluster 1, OID <unprintable>)');
        expectNoSecrets(text);
        expect(claimBucketOwner).not.toHaveBeenCalled();
    });
});

describe("endpointHost", () => {
    it("keeps only host and port, dropping credentials, path and query", async () => {
        vi.resetModules();
        vi.doUnmock("../src/storage/client");
        Object.assign(process.env, {
            S3_ENDPOINT: "http://placeholder", S3_REGION: "r", S3_BUCKET: "b", S3_ACCESS_KEY: "a", S3_SECRET_KEY: "s",
        });
        const { endpointHost } = await import("../src/storage/client");

        expect(endpointHost("https://AKIAEXAMPLE:topsecret@storage.example.com:9000/bucket?X-Amz-Signature=abc")).toBe(
            "storage.example.com:9000"
        );
        expect(endpointHost("not a url")).toBe("<unparseable endpoint>");
    });
});
