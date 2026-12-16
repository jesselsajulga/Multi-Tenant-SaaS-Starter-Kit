import { describe, expect, it, vi } from "vitest";

// The real presigner, offline (signing needs no network). Fixed test-only settings,
// so storage/client.ts never sees real ones.
vi.mock("../src/storage/client", async () => {
    const { S3Client } = await import("@aws-sdk/client-s3");
    return {
        storageBucket: "saas-files",
        s3Client: new S3Client({
            endpoint: "http://127.0.0.1:1",
            region: "us-east-1",
            forcePathStyle: true,
            credentials: { accessKeyId: "test-access-key", secretAccessKey: "test-secret-key" },
        }),
    };
});

import { attachmentDisposition, createDownloadUrl, createUploadUrl } from "../src/storage/service";

describe("createDownloadUrl", () => {
    it("forces a download with a safely encoded filename", async () => {
        const url = new URL(await createDownloadUrl("org/project/file", 'résumé "v2"\r\n.html'));
        expect(url.searchParams.get("response-content-disposition")).toBe(
            `attachment; filename="r_sum_ _v2___.html"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22v2%22%0D%0A.html`
        );
    });

    it("percent-encodes characters RFC 8187 does not allow raw", () => {
        expect(attachmentDisposition("a'(b)*.txt")).toBe(
            `attachment; filename="a'(b)*.txt"; filename*=UTF-8''a%27%28b%29%2A.txt`
        );
    });
});

describe("createUploadUrl", () => {
    it("binds the declared size and content type into the signature", async () => {
        const url = new URL(await createUploadUrl({ storageKey: "org/project/file", contentType: "text/plain", contentLength: 1024 }));

        // A PUT with any other Content-Length or Content-Type no longer matches the
        // signature, so the store refuses it (see storage-upload.silo.test.ts).
        expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");
    });
});
