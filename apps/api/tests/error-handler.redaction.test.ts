import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { DeleteObjectCommand, S3Client } from "@aws-sdk/client-s3";

// What the central error handler logs. Never connects to a database or to Silo:
// the S3 error comes from a real S3Client talking to a throwaway local HTTP server.
vi.mock("../src/db", () => ({ prisma: {}, getTenantPrisma: vi.fn(), getUserPrisma: vi.fn() }));

import { buildApp } from "../src/app";

const ACCESS_KEY = "AKIAFAKEHANDLERKEY01";
const PASSWORD = "hunter2-handler-password";
const SECRETS = [ACCESS_KEY, "HANDLER-STRING-TO-SIGN", "handlerdeadbeefsignature", "HANDLER-CANONICAL", PASSWORD, "admin:"];

const signatureXml = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>SignatureDoesNotMatch</Code>
<Message>The request signature we calculated does not match the signature you provided.</Message>
<AWSAccessKeyId>${ACCESS_KEY}</AWSAccessKeyId><StringToSign>HANDLER-STRING-TO-SIGN</StringToSign>
<SignatureProvided>handlerdeadbeefsignature</SignatureProvided><CanonicalRequest>HANDLER-CANONICAL</CanonicalRequest></Error>`;

describe("central error handler logging", () => {
    let stub: http.Server;
    let s3: S3Client;
    const app = buildApp();
    const logged: unknown[][] = [];

    beforeAll(async () => {
        stub = http.createServer((req, res) => {
            req.resume();
            res.writeHead(403, { "content-type": "application/xml" }).end(signatureXml);
        });
        await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
        s3 = new S3Client({
            endpoint: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`,
            region: "us-east-1",
            forcePathStyle: true,
            maxAttempts: 1,
            credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: "FAKESECRET" },
        });

        app.addHook("onRequest", async (request) => {
            vi.spyOn(request.log, "error").mockImplementation((...args: unknown[]) => void logged.push(args));
        });
        app.get("/__test/s3", async () => s3.send(new DeleteObjectCommand({ Bucket: "b", Key: "k" })));
        app.get("/__test/db", async () => {
            throw Object.assign(new Error(`Can't reach database server at postgresql://admin:${PASSWORD}@db.internal:5432/x`), {
                name: "PrismaClientInitializationError",
                errorCode: "P1001",
            });
        });
        app.get("/__test/4xx", async () => {
            throw Object.assign(new Error("Invalid file parameters"), { statusCode: 400 });
        });
        await app.ready();
    });

    afterAll(async () => {
        await app.close();
        stub.close();
    });

    it.each([
        ["/__test/s3", { name: "SignatureDoesNotMatch", code: "SignatureDoesNotMatch", status: 403 }],
        ["/__test/db", { name: "PrismaClientInitializationError", code: "P1001" }],
    ])("logs only identifiers and stack frames for %s", async (url, expectedErr) => {
        logged.length = 0;
        const res = await app.inject({ method: "GET", url });

        expect(res.statusCode).toBe(500);
        expect(logged).toHaveLength(1);
        const [fields, msg] = logged[0] as [Record<string, unknown>, string];
        expect(msg).toBe("Request failed");
        expect(fields.err).toEqual(expectedErr);
        expect(fields.message).toBeUndefined();
        expect((fields.frames as string[]).every((frame) => frame.startsWith("at "))).toBe(true);
        const text = JSON.stringify(logged);
        for (const secret of SECRETS) expect(text).not.toContain(secret);
    });

    it("keeps the 4xx message, which the client already receives", async () => {
        logged.length = 0;
        const res = await app.inject({ method: "GET", url: "/__test/4xx" });

        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual({ error: "Invalid file parameters" });
        expect(logged[0][0]).toMatchObject({ statusCode: 400, message: "Invalid file parameters" });
    });
});
