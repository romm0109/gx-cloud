import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Readable } from 'node:stream';
import { isValidStorageKey } from './fs.js';
import type { ObjectStore } from './types.js';

export interface S3ObjectStoreOptions {
  /**
   * e.g. `https://<account-id>.r2.cloudflarestorage.com` for Cloudflare R2. Unset: AWS S3's
   * regional endpoint.
   */
  endpoint?: string;
  bucket: string;
  /** R2 uses `auto`; AWS S3 needs the bucket's region. */
  region: string;
  /** Both or neither. Unset: the SDK's default credential chain (on ECS, the task role). */
  accessKeyId?: string;
  secretAccessKey?: string;
  /** Tests pass a client; otherwise one is built from the options. */
  client?: S3Client;
}

/** S3 deletes at most this many keys per request. */
const DELETE_BATCH = 1000;

const isNotFound = (err: unknown) =>
  err instanceof Error &&
  (err.name === 'NoSuchKey' ||
    err.name === 'NotFound' ||
    (err as { $metadata?: { httpStatusCode?: number } }).$metadata
      ?.httpStatusCode === 404);

/**
 * Object store on S3 or an S3-compatible service (Cloudflare R2). With an endpoint, presigned URLs
 * use path style (`${endpoint}/${bucket}/${key}`), so the sandbox only has to reach the endpoint's
 * host. Without one (AWS S3), they are virtual-hosted on the regional endpoint
 * (`<bucket>.s3.<region>.amazonaws.com`).
 */
export class S3ObjectStore implements ObjectStore {
  readonly client: S3Client;
  private readonly bucket: string;
  private readonly presignHosts: string[];

  constructor(opts: S3ObjectStoreOptions) {
    this.bucket = opts.bucket;
    const credentials =
      opts.accessKeyId && opts.secretAccessKey
        ? {
            accessKeyId: opts.accessKeyId,
            secretAccessKey: opts.secretAccessKey,
          }
        : undefined;
    if (opts.endpoint) {
      this.presignHosts = [new URL(opts.endpoint).hostname];
      this.client =
        opts.client ??
        new S3Client({
          endpoint: opts.endpoint,
          region: opts.region,
          ...(credentials ? { credentials } : {}),
          forcePathStyle: true,
        });
    } else {
      // The SDK signs virtual-hosted URLs, or path style on the regional host for bucket names
      // that can't be a DNS label (e.g. with dots): allow both.
      const regional = `s3.${opts.region}.amazonaws.com`;
      this.presignHosts = [`${opts.bucket}.${regional}`, regional];
      this.client =
        opts.client ??
        new S3Client({
          region: opts.region,
          ...(credentials ? { credentials } : {}),
        });
    }
  }

  private check(key: string): string {
    if (!isValidStorageKey(key)) throw new Error(`Invalid storage key: ${key}`);
    return key;
  }

  async put(key: string, body: Buffer | Readable): Promise<void> {
    this.check(key);
    if (Buffer.isBuffer(body)) {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentLength: body.length,
        }),
      );
      return;
    }
    // A stream has no known length: multipart upload, in parts, without buffering it all.
    await new Upload({
      client: this.client,
      params: { Bucket: this.bucket, Key: key, Body: body },
    }).done();
  }

  async get(key: string): Promise<Buffer | null> {
    this.check(key);
    try {
      const res = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      if (!res.Body) return Buffer.alloc(0);
      return Buffer.from(await res.Body.transformToByteArray());
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    this.check(key);
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }

  async deletePrefix(prefix: string): Promise<void> {
    // An empty prefix would empty the bucket.
    if (!prefix) throw new Error('deletePrefix needs a non-empty prefix');
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      for (const o of page.Contents ?? []) if (o.Key) keys.push(o.Key);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);

    for (let i = 0; i < keys.length; i += DELETE_BATCH) {
      const batch = keys.slice(i, i + DELETE_BATCH);
      const res = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
        }),
      );
      if (res.Errors && res.Errors.length > 0) {
        const first = res.Errors[0]!;
        throw new Error(
          `Couldn't delete ${res.Errors.length} object(s) under ${prefix}: ${first.Key} ${first.Code ?? ''}`.trim(),
        );
      }
    }
  }

  async presignPut(key: string, ttlSeconds: number): Promise<string> {
    this.check(key);
    return getSignedUrl(
      this.client,
      new PutObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: ttlSeconds },
    );
  }

  async presignGet(key: string, ttlSeconds: number): Promise<string> {
    this.check(key);
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: ttlSeconds },
    );
  }

  /** The hosts of the presigned URLs: the endpoint's, or AWS S3's regional ones. */
  hosts(): string[] {
    return [...this.presignHosts];
  }
}
