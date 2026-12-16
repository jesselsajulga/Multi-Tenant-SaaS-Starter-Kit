import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

// Real enforcement by a real S3-compatible store, through the app's own createUploadUrl.
// Opt-in: set STORAGE_UPLOAD_TEST_S3_URL to a DEDICATED test store, credentials in the
// userinfo, e.g. http://user:pass@127.0.0.1:19000 (a throwaway Silo container). The
// suite works only in a bucket it creates and removes, and refuses the app's endpoint.
const target = process.env.STORAGE_UPLOAD_TEST_S3_URL;

describe.skipIf(!target)("presigned uploads against a real store", () => {
    const bucket = `upload-enforcement-${randomUUID()}`;
    const written: string[] = [];
    let s3: typeof import("@aws-sdk/client-s3");
    let client: import("@aws-sdk/client-s3").S3Client;
    let createUploadUrl: typeof import("../src/storage/service").createUploadUrl;
    let deleteStoredObject: typeof import("../src/storage/service").deleteStoredObject;

    beforeAll(async () => {
        const url = new URL(target!);
        if (process.env.S3_ENDPOINT && new URL(process.env.S3_ENDPOINT).host === url.host) {
            throw new Error("Refusing to run: STORAGE_UPLOAD_TEST_S3_URL is the application's storage endpoint");
        }
        // storage/client.ts reads these once, at import.
        Object.assign(process.env, {
            S3_ENDPOINT: `${url.protocol}//${url.host}`,
            S3_REGION: "us-east-1",
            S3_BUCKET: bucket,
            S3_ACCESS_KEY: decodeURIComponent(url.username),
            S3_SECRET_KEY: decodeURIComponent(url.password),
            S3_FORCE_PATH_STYLE: "true",
        });
        s3 = await import("@aws-sdk/client-s3");
        ({ s3Client: client } = await import("../src/storage/client"));
        ({ createUploadUrl, deleteStoredObject } = await import("../src/storage/service"));
        await client.send(new s3.CreateBucketCommand({ Bucket: bucket }));
    });

    afterAll(async () => {
        if (!client) return;
        for (const Key of written) await client.send(new s3.DeleteObjectCommand({ Bucket: bucket, Key })).catch(() => {});
        await client.send(new s3.DeleteBucketCommand({ Bucket: bucket })).catch(() => {});
    });

    async function upload(declared: { size: number; type: string }, sent: { size: number; type?: string }) {
        const key = `org/project/${randomUUID()}`;
        written.push(key);
        const url = await createUploadUrl({ storageKey: key, contentType: declared.type, contentLength: declared.size });
        const headers: Record<string, string> = {};
        if (sent.type !== undefined) headers["content-type"] = sent.type;
        // fetch derives Content-Length from the body, as a browser does.
        const res = await fetch(url, { method: "PUT", headers, body: new Uint8Array(sent.size) });
        const stored = await client
            .send(new s3.HeadObjectCommand({ Bucket: bucket, Key: key }))
            .then((head) => ({ size: head.ContentLength, type: head.ContentType }))
            .catch(() => null);
        return { status: res.status, stored };
    }

    it("stores an upload that matches the declared size and type", async () => {
        expect(await upload({ size: 1024, type: "text/plain" }, { size: 1024, type: "text/plain" })).toEqual({
            status: 200,
            stored: { size: 1024, type: "text/plain" },
        });
    });

    it.each([
        ["one byte larger than declared", { size: 1025, type: "text/plain" }],
        ["10 MB larger than declared", { size: 1024 + 10 * 1024 * 1024, type: "text/plain" }],
        ["smaller than declared", { size: 1023, type: "text/plain" }],
        ["a different content type", { size: 1024, type: "text/html" }],
        ["no content type", { size: 1024 }],
    ])("refuses and stores nothing for %s", async (_case, sent) => {
        const result = await upload({ size: 1024, type: "text/plain" }, sent);
        expect(result.status).toBeGreaterThanOrEqual(400);
        expect(result.stored).toBeNull();
    });

    // An expired upload whose PUT never happened (or was refused) leaves no object.
    it("cleanup of an object that was never stored succeeds, and repeating it is harmless", async () => {
        const key = `org/project/${randomUUID()}`;
        await expect(deleteStoredObject(key, bucket)).resolves.toBeUndefined();
        await expect(deleteStoredObject(key, bucket)).resolves.toBeUndefined();
    });
});
