import {
    S3Client,
    HeadBucketCommand,
    CreateBucketCommand,
} from "@aws-sdk/client-s3";

const endpoint = process.env.S3_ENDPOINT;
const region = process.env.S3_REGION;
const bucket = process.env.S3_BUCKET;
const accessKeyId = process.env.S3_ACCESS_KEY;
const secretAccessKey = process.env.S3_SECRET_KEY;

if (
    !endpoint ||
    !region ||
    !bucket ||
    !accessKeyId ||
    !secretAccessKey
) {
    throw new Error("Missing required S3 storage environment variables.");
}

export const storageBucket = bucket;

// Host and port only: never userinfo, path or query, so it is safe to print.
export function endpointHost(url: string): string {
    try {
        return new URL(url).host;
    } catch {
        return "<unparseable endpoint>";
    }
}
export const storageEndpointHost = endpointHost(endpoint);

export const s3Client = new S3Client({
    endpoint,
    region,
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === "true",
    credentials: {
        accessKeyId,
        secretAccessKey,
    },
});

export async function ensureStorageBucket(): Promise<void> {
    try {
        await s3Client.send(
            new HeadBucketCommand({
                Bucket: storageBucket,
            })
        );

        console.log(`Storage bucket "${storageBucket}" is available.`);
    } catch (error: any) {
        const statusCode = error?.$metadata?.httpStatusCode;

        if (statusCode !== 404 && error?.name !== "NotFound") {
            throw error;
        }

        await s3Client.send(
            new CreateBucketCommand({
                Bucket: storageBucket,
            })
        );

        console.log(`Storage bucket "${storageBucket}" created.`);
    }
}
