import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { log } from "./log.ts";

export const BUCKETS = ["photos", "admit-cards", "sheets"] as const;
export type Bucket = (typeof BUCKETS)[number];

let client: S3Client | undefined;
export function s3Client(): S3Client {
  client ??= new S3Client({
    endpoint: process.env.S3_ENDPOINT ?? "http://localhost:8333",
    region: process.env.S3_REGION ?? "us-east-1",
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY ?? "",
      secretAccessKey: process.env.S3_SECRET_KEY ?? "",
    },
  });
  return client;
}

export const s3 = {
  async put(bucket: Bucket | string, key: string, bytes: Uint8Array | string, contentType = "application/octet-stream") {
    await s3Client().send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentType: contentType }));
  },

  /** Returns the object bytes, or null when the key does not exist. */
  async get(bucket: Bucket | string, key: string): Promise<Buffer | null> {
    try {
      const res = await s3Client().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (!res.Body) return null;
      return Buffer.from(await res.Body.transformToByteArray());
    } catch (err: any) {
      if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) return null;
      throw err;
    }
  },

  /** Create the standard buckets if missing (idempotent). */
  async ensureBuckets(buckets: readonly string[] = BUCKETS) {
    for (const Bucket of buckets) {
      try {
        await s3Client().send(new HeadBucketCommand({ Bucket }));
      } catch {
        try {
          await s3Client().send(new CreateBucketCommand({ Bucket }));
          log.info({ bucket: Bucket }, "bucket created");
        } catch (err: any) {
          if (err?.name !== "BucketAlreadyOwnedByYou" && err?.name !== "BucketAlreadyExists") throw err;
        }
      }
    }
  },
};
