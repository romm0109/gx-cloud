import { createHash, randomBytes } from 'node:crypto';
import type {
  ApiKeyDto,
  CreateApiKeyBody,
  CreateApiKeyResponse,
} from '@graph-execution-cloud/contracts';
import { apiKeys, users, withTx, type Db } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, count, desc, eq } from 'drizzle-orm';
import { AppError } from '../../lib/errors.js';

/** API keys for coding agents (data model §3 `api_keys`). Only the SHA-256 hash is stored. */

export type ApiKeyRow = typeof apiKeys.$inferSelect;

export const MAX_API_KEYS = 10;
export const KEY_PREFIX = 'gx_';
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** 62^43 > 2^256, so 43 characters hold any 32 bytes. */
const RANDOM_LENGTH = 43;
const DAY_MS = 24 * 3600 * 1000;

function base62(bytes: Buffer): string {
  let n = BigInt(`0x${bytes.toString('hex')}`);
  let out = '';
  while (n > 0n) {
    out = BASE62[Number(n % 62n)] + out;
    n /= 62n;
  }
  return out.padStart(RANDOM_LENGTH, '0');
}

export function hashKey(key: string): Buffer {
  return createHash('sha256').update(key).digest();
}

/** A new key: `gx_` + 32 random bytes in base62, its display prefix and its hash. */
export function generateKey(): { key: string; prefix: string; hash: Buffer } {
  const random = base62(randomBytes(32));
  const key = KEY_PREFIX + random;
  return { key, prefix: KEY_PREFIX + random.slice(0, 4), hash: hashKey(key) };
}

export function isExpired(
  row: Pick<ApiKeyRow, 'expiresAt'>,
  now: Date,
): boolean {
  return row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime();
}

export function toApiKeyDto(row: ApiKeyRow, now: Date): ApiKeyDto {
  return {
    id: toApiId('key', row.id),
    name: row.name,
    prefix: row.prefix,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    expired: isExpired(row, now),
  };
}

function expiryDate(
  expiresIn: CreateApiKeyBody['expiresIn'],
  now: Date,
): Date | null {
  if (expiresIn === 'never') return null;
  if (expiresIn === '30d') return new Date(now.getTime() + 30 * DAY_MS);
  if (expiresIn === '90d') return new Date(now.getTime() + 90 * DAY_MS);
  const at = new Date(`${expiresIn.date}T23:59:59.999Z`);
  if (Number.isNaN(at.getTime()) || at.getTime() <= now.getTime()) {
    throw new AppError(
      400,
      'invalid_expiry',
      'Pick an expiry date in the future.',
    );
  }
  return at;
}

export async function createKey(
  db: Db,
  userId: string,
  body: CreateApiKeyBody,
  now: Date,
): Promise<CreateApiKeyResponse> {
  const expiresAt = expiryDate(body.expiresIn, now);
  return withTx(db, async (tx) => {
    // One create at a time per user, or parallel ones all count the same keys and pass the limit.
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .for('update');
    const [existing] = await tx
      .select({ n: count() })
      .from(apiKeys)
      .where(eq(apiKeys.userId, userId));
    if ((existing?.n ?? 0) >= MAX_API_KEYS) {
      throw new AppError(
        409,
        'api_key_limit',
        'You can have at most 10 API keys. Revoke one you no longer use.',
      );
    }
    const { key, prefix, hash } = generateKey();
    const [row] = await tx
      .insert(apiKeys)
      .values({
        userId,
        name: body.name,
        prefix,
        keyHash: hash,
        expiresAt,
        createdAt: now,
      })
      .returning();
    return { apiKey: toApiKeyDto(row!, now), key };
  });
}

export async function listKeys(
  db: Db,
  userId: string,
  now: Date,
): Promise<ApiKeyDto[]> {
  const rows = await db
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.userId, userId))
    .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id));
  return rows.map((r) => toApiKeyDto(r, now));
}

export const apiKeyNotFound = () =>
  new AppError(
    404,
    'api_key_not_found',
    'This API key doesn’t exist. It may already be revoked; reload the list.',
  );

/** Deletes the key. `keyId` is the uuid. */
export async function revokeKey(
  db: Db,
  userId: string,
  keyId: string,
): Promise<void> {
  const deleted = await db
    .delete(apiKeys)
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.userId, userId)))
    .returning({ id: apiKeys.id });
  if (deleted.length === 0) throw apiKeyNotFound();
}
