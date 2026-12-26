// S3-compatible storage for files shared in meetings (roadmap 3.7) and recordings (3.8): SeaweedFS in
// development, any S3 in production.
//
// Shared files never pass through this server. A browser uploads straight to the storage with a signed form
// (a presigned POST) that names the one object it may write and caps its size; downloads are signed
// links that work for a few minutes and always download, never open in the browser.
//
// Recordings are made on this server and uploaded from it.
//
// Storage is optional. If it is not configured, or cannot be reached at startup, file sharing and
// recording are off and meetings work as before.

import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { config } from "./config.js";

const settings = config.storage;

const clientFor = (endpoint: string | null) =>
  settings &&
  new S3Client({
    region: settings.region,
    ...(endpoint && { endpoint }),
    forcePathStyle: settings.forcePathStyle,
    credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
    // Since early 2025 the SDK adds checksums to every upload by default, framing streamed bodies as
    // "aws-chunked". AWS understands that; many S3-compatible stores don't, and would keep the framing as
    // part of the file. Only operations that require a checksum (deleting several objects) send one.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    // Fail fast rather than hold up a request while the storage is unreachable.
    requestHandler: { connectionTimeout: 3000, requestTimeout: 10000 },
  });

/** For this server's own requests. */
const s3 = clientFor(settings?.endpoint ?? null);
/** For signing what browsers use: the address they can reach. */
const publicS3 = settings?.publicEndpoint === settings?.endpoint ? s3 : clientFor(settings?.publicEndpoint ?? null);

let up = false;

/** Whether files can be shared: storage is configured and was reachable at startup. */
export const storageIsUp = () => up;

/** Where the files are, without keys, for messages. */
export const describeStorage = () =>
  settings ? `${settings.endpoint ?? "AWS S3"} bucket "${settings.bucket}"` : "not configured";

/**
 * Checks the bucket at startup. In development a missing bucket is created; in production it must
 * exist. Never throws: a problem is logged and file sharing stays off.
 */
export async function startStorage(): Promise<void> {
  if (!s3 || !settings) {
    console.log("Storage: not configured (S3_BUCKET); file sharing is off");
    return;
  }
  try {
    try {
      await s3.send(new HeadBucketCommand({ Bucket: settings.bucket }));
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status !== 404 || process.env.NODE_ENV === "production") throw error;
      await s3.send(new CreateBucketCommand({ Bucket: settings.bucket }));
      console.log(`Storage: created bucket "${settings.bucket}"`);
    }
    if (process.env.NODE_ENV !== "production") await allowBrowsers();
    up = true;
    console.log(`Storage: ${describeStorage()}`);
  } catch (error) {
    console.warn(
      `Storage: cannot use ${describeStorage()}, so file sharing is off:`,
      (error as Error).name === "Error" ? (error as Error).message : (error as Error).name,
    );
    if (process.env.NODE_ENV !== "production") console.warn("Start it with `npm run services:up`.");
  }
}

/**
 * Lets the web app's pages upload to the bucket and read the answer (CORS). Development only: in
 * production the bucket's owner sets this rule (README, "Files and notes").
 */
async function allowBrowsers() {
  if (!s3 || !settings) return;
  const origins = config.corsOrigin === "*" ? ["*"] : ([] as string[]).concat(config.corsOrigin);
  try {
    await s3.send(
      new PutBucketCorsCommand({
        Bucket: settings.bucket,
        CORSConfiguration: {
          CORSRules: [
            { AllowedOrigins: origins, AllowedMethods: ["POST", "GET"], AllowedHeaders: ["*"], MaxAgeSeconds: 3600 },
          ],
        },
      }),
    );
  } catch (error) {
    console.warn(
      "Storage: could not set the bucket's CORS rule; browsers may not be able to upload:",
      (error as Error).name,
    );
  }
}

/** The object a shared file is kept in. */
export const fileKey = (sessionId: string, fileId: string) => `files/${sessionId}/${fileId}`;

/** The object a recording's video is kept in. */
export const recordingKey = (sessionId: string, recordingId: string) => `recordings/${sessionId}/${recordingId}.mp4`;

/**
 * Uploads a file from this server's disk (a finished recording). One request, so at most 5 GB: the
 * longest recording (RECORDING_MAX_MINUTES) stays well under that.
 */
export async function uploadFromDisk(key: string, path: string, contentType: string): Promise<number> {
  if (!s3 || !settings) throw new Error("Storage is not configured");
  const { size } = await stat(path);
  await s3.send(
    new PutObjectCommand({
      Bucket: settings.bucket,
      Key: key,
      Body: createReadStream(path),
      ContentLength: size,
      ContentType: contentType,
    }),
  );
  return size;
}

/**
 * A form the browser posts the file to (as multipart/form-data: these fields, then `file`). The
 * storage refuses anything over `size` bytes, any other object name and any other content type.
 */
export async function uploadForm(key: string, size: number, contentType: string) {
  if (!publicS3 || !settings) throw new Error("Storage is not configured");
  return createPresignedPost(publicS3, {
    Bucket: settings.bucket,
    Key: key,
    Conditions: [
      ["content-length-range", 1, size],
      ["eq", "$Content-Type", contentType],
    ],
    Fields: { "Content-Type": contentType },
    Expires: config.files.linkSeconds,
  });
}

/** The stored object's size in bytes, or null if there is none (the upload never happened). */
export async function storedSize(key: string): Promise<number | null> {
  if (!s3 || !settings) return null;
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: settings.bucket, Key: key }));
    return head.ContentLength ?? null;
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status === 404) return null;
    throw error;
  }
}

/**
 * A link that downloads the file under its own name, working for a few minutes. It is always a
 * download (Content-Disposition: attachment, sent as a generic type), so nothing shared can run as a
 * page.
 */
export async function downloadLink(key: string, name: string): Promise<string> {
  if (!publicS3 || !settings) throw new Error("Storage is not configured");
  // A plain-ASCII name for old browsers, and the real one (RFC 5987) for the rest.
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return getSignedUrl(
    publicS3,
    new GetObjectCommand({
      Bucket: settings.bucket,
      Key: key,
      ResponseContentDisposition: `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      ResponseContentType: "application/octet-stream",
    }),
    { expiresIn: config.files.linkSeconds },
  );
}

/** Deletes objects (missing ones are fine). Throws if the storage refused, so the caller can retry later. */
export async function deleteObjects(keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  if (!s3 || !settings) throw new Error("Storage is not configured");
  // At most 1,000 keys per request.
  for (let i = 0; i < keys.length; i += 1000) {
    const result = await s3.send(
      new DeleteObjectsCommand({
        Bucket: settings.bucket,
        Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
      }),
    );
    if (result.Errors?.length) throw new Error(`Storage refused to delete ${result.Errors.length} file(s)`);
  }
}
