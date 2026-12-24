import { createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import type { ObjectStore } from './types.js';

export type StorageMethod = 'GET' | 'PUT';

function sign(
  key: string,
  method: StorageMethod,
  exp: number,
  signingKey: string,
): string {
  return createHmac('sha256', signingKey)
    .update(`${method} ${key} ${exp}`)
    .digest('hex');
}

/** Checks a presigned `/storage` URL's signature and expiry. */
export function verifyStorageSignature(
  key: string,
  method: string,
  exp: string | number,
  sig: string,
  signingKey: string,
  now: Date = new Date(),
): boolean {
  if (method !== 'GET' && method !== 'PUT') return false;
  const expNum = typeof exp === 'number' ? exp : Number(exp);
  if (!Number.isInteger(expNum) || expNum < Math.floor(now.getTime() / 1000))
    return false;
  if (typeof sig !== 'string' || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const expected = Buffer.from(sign(key, method, expNum, signingKey), 'hex');
  return timingSafeEqual(expected, Buffer.from(sig, 'hex'));
}

export function isValidStorageKey(key: string): boolean {
  if (
    !key ||
    key.length > 1024 ||
    key.startsWith('/') ||
    key.includes('\\') ||
    key.includes('\0')
  )
    return false;
  return key.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

/** Object store on the local disk; serves presigned URLs at `${publicUrl}/storage/<key>`. */
export class FsObjectStore implements ObjectStore {
  readonly dir: string;
  private readonly publicUrl: string;
  private readonly browserUrl: string;
  readonly signingKey: string;
  private readonly now: () => Date;

  /**
   * `publicUrl` is where the runner reaches `/storage`; `browserUrl` (default: `publicUrl`) is
   * where the user's browser does, which differs when the sandbox reaches this machine by an alias.
   */
  constructor(opts: {
    dir: string;
    publicUrl: string;
    browserUrl?: string;
    signingKey: string;
    now?: () => Date;
  }) {
    this.dir = resolve(opts.dir);
    this.publicUrl = opts.publicUrl.replace(/\/$/, '');
    this.browserUrl = (opts.browserUrl ?? opts.publicUrl).replace(/\/$/, '');
    this.signingKey = opts.signingKey;
    this.now = opts.now ?? (() => new Date());
  }

  /** Absolute path of a key. Throws on keys that could escape the folder. */
  pathFor(key: string): string {
    if (!isValidStorageKey(key)) throw new Error(`Invalid storage key: ${key}`);
    const p = resolve(this.dir, key);
    if (!p.startsWith(this.dir + sep))
      throw new Error(`Invalid storage key: ${key}`);
    return p;
  }

  async put(key: string, body: Buffer | Readable): Promise<void> {
    const path = this.pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      await pipeline(
        Buffer.isBuffer(body) ? Readable.from([body]) : body,
        createWriteStream(tmp),
      );
      await rename(tmp, path);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.pathFor(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  /** The file's size, or null when the key doesn't exist. */
  async size(key: string): Promise<number | null> {
    try {
      const s = await stat(this.pathFor(key));
      return s.isFile() ? s.size : null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  /** A read stream and size, or null when the key doesn't exist. `range` is inclusive, as in HTTP. */
  async open(
    key: string,
    range?: { start: number; end: number },
  ): Promise<{ stream: Readable; size: number } | null> {
    const path = this.pathFor(key);
    try {
      const s = await stat(path);
      if (!s.isFile()) return null;
      return { stream: createReadStream(path, range), size: s.size };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true });
  }

  async deletePrefix(prefix: string): Promise<void> {
    if (!existsSync(this.dir)) return;
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
          if ((await readdir(full)).length === 0)
            await rm(full, { recursive: true, force: true });
        } else if (
          relative(this.dir, full).split(sep).join('/').startsWith(prefix)
        ) {
          await rm(full, { force: true });
        }
      }
    };
    await walk(this.dir);
  }

  private presign(
    key: string,
    method: StorageMethod,
    ttlSeconds: number,
    base = this.publicUrl,
  ): string {
    this.pathFor(key);
    const exp = Math.floor(this.now().getTime() / 1000) + ttlSeconds;
    const sig = sign(key, method, exp, this.signingKey);
    const encoded = key.split('/').map(encodeURIComponent).join('/');
    return `${base}/storage/${encoded}?method=${method}&exp=${exp}&sig=${sig}`;
  }

  async presignPut(key: string, ttlSeconds: number): Promise<string> {
    return this.presign(key, 'PUT', ttlSeconds);
  }

  async presignGet(
    key: string,
    ttlSeconds: number,
    opts: { browser?: boolean } = {},
  ): Promise<string> {
    return this.presign(
      key,
      'GET',
      ttlSeconds,
      opts.browser ? this.browserUrl : this.publicUrl,
    );
  }

  /** None: the URLs are on `PUBLIC_API_URL`, which the sandbox already reaches. */
  hosts(): string[] {
    return [];
  }
}
