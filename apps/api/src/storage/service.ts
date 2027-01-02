import {
    DeleteObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    ListObjectsV2Command,
    PutObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Readable } from "node:stream";
import { s3Client, storageBucket } from "./client";
import { SafeMessageError } from "./safe-error";
import { UPLOAD_URL_EXPIRY_SECONDS } from "./lifecycle";

// Cleanup delays are derived from this; see uploadWindowClosesAt.
const UPLOAD_URL_EXPIRY = UPLOAD_URL_EXPIRY_SECONDS;
const DOWNLOAD_URL_EXPIRY = 5 * 60;

interface CreateUploadUrlInput {
    storageKey: string;
    contentType: string;
    contentLength: number;
}

interface StoredObjectMetadata {
    size: number;
    contentType: string | undefined;
}

export async function createUploadUrl({
    storageKey,
    contentType,
    contentLength,
}: CreateUploadUrlInput): Promise<string> {
    const command = new PutObjectCommand({
        Bucket: storageBucket,
        Key: storageKey,
        ContentType: contentType,
        ContentLength: contentLength,
    });

    // Signed, so the store refuses a PUT whose size or type differs from what was
    // declared (and size-limited); the presigner leaves content-type out by default.
    return getSignedUrl(s3Client, command, {
        expiresIn: UPLOAD_URL_EXPIRY,
        signableHeaders: new Set(["content-length", "content-type"]),
    });
}

export async function getStoredObjectMetadata(
    storageKey: string,
    options: { abortSignal?: AbortSignal } = {}
): Promise<StoredObjectMetadata | null> {
    try {
        const result = await s3Client.send(
            new HeadObjectCommand({
                Bucket: storageBucket,
                Key: storageKey,
            }),
            { abortSignal: options.abortSignal }
        );

        if (result.ContentLength === undefined) {
            return null;
        }

        return {
            size: result.ContentLength,
            contentType: result.ContentType,
        };
    } catch (error: any) {
        const statusCode = error?.$metadata?.httpStatusCode;

        if (statusCode === 404 || error?.name === "NotFound") {
            return null;
        }

        throw error;
    }
}

// RFC 6266 attachment header: an ASCII fallback for old clients plus the exact
// UTF-8 name (RFC 8187). Forcing a download stops uploaded HTML/SVG from rendering.
export function attachmentDisposition(filename: string): string {
    const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
    const encoded = encodeURIComponent(filename).replace(
        /['()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
    );
    return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export async function createDownloadUrl(
    storageKey: string,
    filename: string
): Promise<string> {
    const command = new GetObjectCommand({
        Bucket: storageBucket,
        Key: storageKey,
        ResponseContentDisposition: attachmentDisposition(filename),
    });

    return getSignedUrl(s3Client, command, {
        expiresIn: DOWNLOAD_URL_EXPIRY,
    });
}

// One page of keys in the configured bucket. Only completed PUTs are listed.
export async function listStoredObjects(
    continuationToken?: string,
    pageSize = 1000,
    options: { abortSignal?: AbortSignal } = {}
): Promise<{ keys: string[]; lastModified: Map<string, Date>; nextToken?: string }> {
    const page = await s3Client.send(
        new ListObjectsV2Command({
            Bucket: storageBucket,
            ContinuationToken: continuationToken,
            MaxKeys: pageSize,
        }),
        { abortSignal: options.abortSignal }
    );

    return {
        keys: (page.Contents ?? []).flatMap(({ Key }) => (Key ? [Key] : [])),
        lastModified: new Map(
            (page.Contents ?? []).flatMap(({ Key, LastModified }) => (Key && LastModified ? [[Key, LastModified]] : []))
        ),
        nextToken: page.IsTruncated ? page.NextContinuationToken : undefined,
    };
}

export class ObjectTooLargeError extends SafeMessageError {}

// Counts while reading, so a wrong size in the database cannot fill the memory.
export async function readStoredObject(storageKey: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
    const { Body } = await s3Client.send(
        new GetObjectCommand({ Bucket: storageBucket, Key: storageKey }),
        { abortSignal: signal }
    );
    const parts: Buffer[] = [];
    let size = 0;
    // The signal above covers only the request; destroying the body stops a stalled download.
    const body = Body as Readable;
    const stop = () => body.destroy(new SafeMessageError("Download was stopped"));
    signal?.addEventListener("abort", stop, { once: true });
    try {
        for await (const part of body) {
            size += part.length;
            if (size > maxBytes) throw new ObjectTooLargeError("Stored object is larger than allowed");
            parts.push(part);
        }
    } finally {
        signal?.removeEventListener("abort", stop);
    }
    return Buffer.concat(parts);
}

export async function deleteStoredObject(
    storageKey: string,
    bucket: string = storageBucket,
    options: { abortSignal?: AbortSignal } = {}
): Promise<void> {
    // The SDK has no request timeout by default; callers that need a deadline pass a signal.
    await s3Client.send(
        new DeleteObjectCommand({
            Bucket: bucket,
            Key: storageKey,
        }),
        { abortSignal: options.abortSignal }
    );
}

// Names the one database whose File rows decide what in this bucket is garbage.
// Not an upload key, so the reconciler never treats it as an orphan.
export const BUCKET_OWNER_KEY = ".storage-owner.json";

export async function readBucketOwner(
    key = BUCKET_OWNER_KEY,
    options: { abortSignal?: AbortSignal } = {}
): Promise<string | null> {
    try {
        const object = await s3Client.send(new GetObjectCommand({ Bucket: storageBucket, Key: key }), {
            abortSignal: options.abortSignal,
        });
        // null means "no object"; an object with no readable body is still a marker.
        return (await object.Body?.transformToString()) ?? "";
    } catch (error) {
        if ((error as { name?: string }).name === "NoSuchKey") return null;
        throw error;
    }
}

// Create-only (If-None-Match: *), so an existing claim is never overwritten.
// Returns false when the bucket is already claimed.
export async function claimBucketOwner(owner: string, key = BUCKET_OWNER_KEY): Promise<boolean> {
    try {
        await s3Client.send(
            new PutObjectCommand({ Bucket: storageBucket, Key: key, Body: owner, ContentType: "application/json", IfNoneMatch: "*" })
        );
        return true;
    } catch (error) {
        if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 412) return false;
        throw error;
    }
}
