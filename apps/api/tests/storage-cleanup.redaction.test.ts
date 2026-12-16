import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { Writable } from "node:stream";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { DeleteObjectCommand, S3Client } from "@aws-sdk/client-s3";

// What the worker writes to logs and to StorageCleanupJob.lastError when storage or
// the database fails. Uses the real Fastify/pino logger and a genuine AWS SDK error
// (from a real S3Client talking to a throwaway local HTTP server; never Silo).

const { queryRaw, updateMany, deleteStoredObject, listStoredObjects, readBucketOwner } = vi.hoisted(() => ({
    queryRaw: vi.fn(),
    updateMany: vi.fn(),
    deleteStoredObject: vi.fn(),
    listStoredObjects: vi.fn(),
    readBucketOwner: vi.fn(),
}));
vi.mock("../src/db", () => ({
    prisma: {
        $transaction: vi.fn(async (callback) => callback({ $queryRaw: queryRaw })),
        $queryRaw: vi.fn(),
        storageCleanupJob: { updateMany },
    },
}));
vi.mock("../src/storage/service", () => ({
    BUCKET_OWNER_KEY: ".storage-owner.json",
    deleteStoredObject,
    listStoredObjects,
    readBucketOwner,
}));
vi.mock("../src/storage/client", () => ({ storageBucket: "saas-files" }));
vi.mock("../src/storage/upload-expiry", () => ({ expireAbandonedUploads: vi.fn().mockResolvedValue(0) }));

import { processStorageCleanupBatch, startStorageCleanupWorker, StorageRequestAbortedError } from "../src/workers/storage-cleanup.worker";
import { describeSafeError, safeErrorSummary } from "../src/storage/safe-error";

// Synthetic secrets. None may appear in any log line or lastError.
const ACCESS_KEY = "AKIAFAKEACCESSKEY01";
const SECRET_KEY = "wJalrXUtnFAKESECRETKEY0123456789";
const PASSWORD = "hunter2-db-password";
const SIGNATURE = "deadbeefcafe0123456789signature";
const SECRETS = [ACCESS_KEY, SECRET_KEY, PASSWORD, SIGNATURE, "X-Amz-Signature=", "X-Amz-Credential=", "admin:"];

const SIGNED_URL =
    `http://admin:${PASSWORD}@silo.local:9000/saas-files/org/proj/file?X-Amz-Algorithm=AWS4-HMAC-SHA256` +
    `&X-Amz-Credential=${ACCESS_KEY}%2F20261215%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Signature=${SIGNATURE}`;

let server: http.Server;
let sdkError: Error & Record<string, unknown>;

beforeAll(async () => {
    // A storage server that rejects with an S3 error whose message echoes a signed URL.
    server = http.createServer((req, res) => {
        req.resume();
        res.writeHead(403, { "content-type": "application/xml", "x-amz-request-id": "REQ123" });
        res.end(
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code>` +
                `<Message>Access Denied for ${SIGNED_URL.replace(/&/g, "&amp;")} using secret ${SECRET_KEY}</Message>` +
                `<RequestId>REQ123</RequestId></Error>`
        );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const client = new S3Client({
        endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        region: "us-east-1",
        forcePathStyle: true,
        credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
        maxAttempts: 1,
    });
    sdkError = await client.send(new DeleteObjectCommand({ Bucket: "saas-files", Key: "org/proj/file" })).catch((e) => e);
    client.destroy();
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

function prismaConnectionError() {
    return Object.assign(
        new Error(`Can't reach database server at postgresql://admin:${PASSWORD}@db.internal:5432/saas_starter`),
        { name: "PrismaClientInitializationError", errorCode: "P1001" }
    );
}

// The API's real logger configuration (src/app.ts uses `logger: true`), captured.
function captureLogger() {
    const lines: string[] = [];
    const stream = new Writable({
        write(chunk, _enc, done) {
            lines.push(chunk.toString());
            done();
        },
    });
    const app = Fastify({ logger: { level: "info", stream } });
    return { logger: app.log, output: () => lines.join("") };
}

const ORG = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const claimedJob = () => ({
    id: "job-1",
    storageKey: `${ORG}/${PROJECT}/33333333-3333-4333-8333-333333333333`,
    bucket: "saas-files",
    organizationId: ORG,
    projectId: PROJECT,
    attempts: 1,
    lockToken: "token-1",
    previousStatus: "PENDING",
});

const expectNoSecrets = (text: string) => {
    for (const secret of SECRETS) expect(text).not.toContain(secret);
};

beforeEach(() => {
    vi.clearAllMocks();
    queryRaw.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([claimedJob()]).mockResolvedValue([]);
    updateMany.mockReset().mockResolvedValue({ count: 1 });
});

describe("the genuine SDK error used below", () => {
    it("really carries the synthetic secrets, so the redaction tests are meaningful", () => {
        expect(sdkError.name).toBe("AccessDenied");
        expect((sdkError.$metadata as { httpStatusCode: number }).httpStatusCode).toBe(403);
        expect(sdkError.message).toContain(SIGNATURE);
        expect(sdkError.message).toContain(SECRET_KEY);
    });
});

describe("worker error output is sanitized", () => {
    it("a failed delete: lastError keeps the error identity but no secrets", async () => {
        deleteStoredObject.mockRejectedValueOnce(sdkError);

        await processStorageCleanupBatch({ logger: captureLogger().logger });

        const lastError: string = updateMany.mock.calls[0][0].data.lastError;
        expectNoSecrets(lastError);
        expect(lastError).toContain("AccessDenied");
        expect(lastError).toContain("403");
    });

    it("a failed outcome save is logged without the connection string", async () => {
        deleteStoredObject.mockRejectedValueOnce(sdkError);
        updateMany.mockRejectedValueOnce(prismaConnectionError());
        const { logger, output } = captureLogger();

        await processStorageCleanupBatch({ logger });

        expect(output()).toContain("P1001");
        expectNoSecrets(output());
    });

    it("a failed reconciliation and a failed batch are logged without secrets", async () => {
        readBucketOwner.mockRejectedValueOnce(sdkError);
        queryRaw.mockReset().mockRejectedValue(prismaConnectionError());
        const { logger, output } = captureLogger();

        const worker = startStorageCleanupWorker({ intervalMs: 60_000, logger });
        await vi.waitFor(() => expect(output()).toContain("Storage cleanup batch failed"));
        await worker.stop();

        expect(output()).toContain("Storage reconciliation failed");
        expect(output()).toContain("AccessDenied");
        expect(output()).toContain("P1001");
        expectNoSecrets(output());
    });
});

describe("why sanitizing is needed: the raw error through the real logger", () => {
    it("pino serializes the raw SDK error's message and metadata verbatim", () => {
        const { logger, output } = captureLogger();
        logger.error({ err: sdkError }, "raw");
        const line = JSON.parse(output());

        // Evidence for the fix above: without it, these reach the log.
        expect(line.err.message).toContain(SIGNATURE);
        expect(line.err.message).toContain(SECRET_KEY);
        expect(Object.keys(line.err)).toEqual(expect.arrayContaining(["type", "message", "stack", "$metadata"]));
        // Recorded fact: this SDK version does not put request headers on the error.
        expect(output()).not.toContain("authorization");
    });
});

describe("safeErrorSummary / describeSafeError", () => {
    const hostile = () =>
        Object.assign(new Error(`GET ${SIGNED_URL} failed`), {
            name: "SignatureDoesNotMatch",
            Code: "SignatureDoesNotMatch",
            $metadata: { httpStatusCode: 403, requestId: SIGNATURE },
            $response: { headers: { authorization: `AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}, Signature=${SIGNATURE}` } },
            request: { url: SIGNED_URL, headers: { "x-amz-security-token": SECRET_KEY } },
            config: { credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY } },
            cause: prismaConnectionError(),
        });

    it("logs only identifiers, even for an error carrying headers, request, config and cause", () => {
        const { logger, output } = captureLogger();
        logger.error({ err: safeErrorSummary(hostile()) }, "sanitized");

        expect(JSON.parse(output()).err).toEqual({ name: "SignatureDoesNotMatch", code: "SignatureDoesNotMatch", status: 403 });
        expectNoSecrets(output());
    });

    it("persists only identifiers", () => {
        const text = describeSafeError(hostile());
        expect(text).toBe("SignatureDoesNotMatch (status=403); details withheld");
        expectNoSecrets(describeSafeError(prismaConnectionError()));
        expect(describeSafeError(prismaConnectionError())).toBe("PrismaClientInitializationError (code=P1001); details withheld");
    });

    it("drops identifiers that are really free text", () => {
        const sneaky = Object.assign(new Error("x"), { name: `postgresql://admin:${PASSWORD}@db`, code: `Credential=${ACCESS_KEY}` });
        expect(safeErrorSummary(sneaky)).toEqual({});
        expect(describeSafeError(sneaky)).toBe("Error; details withheld");
        expect(describeSafeError(`raw string with ${SECRET_KEY}`)).toBe("Error; details withheld");
    });

    it("keeps messages the worker wrote itself", () => {
        const own = new StorageRequestAbortedError("Storage bucket listing timed out after 15000ms");
        expect(safeErrorSummary(own)).toEqual({ name: "Error", message: "Storage bucket listing timed out after 15000ms" });
        expect(describeSafeError(own)).toBe("Storage bucket listing timed out after 15000ms");
    });
});
