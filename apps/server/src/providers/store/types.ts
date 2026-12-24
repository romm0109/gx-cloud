import type { Readable } from 'node:stream';

export interface ObjectStore {
  put(key: string, body: Buffer | Readable): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
  deletePrefix(prefix: string): Promise<void>;
  presignPut(key: string, ttlSeconds: number): Promise<string>;
  /**
   * A signed GET URL. By default for the runner (a docker sandbox reaches this machine by its
   * alias); `{ browser: true }` for a URL the user's browser opens, such as the demo player.
   */
  presignGet(
    key: string,
    ttlSeconds: number,
    opts?: { browser?: boolean },
  ): Promise<string>;
  /** The hosts a sandbox must reach to use the presigned URLs (added to its `allowOut`). */
  hosts(): string[];
}
