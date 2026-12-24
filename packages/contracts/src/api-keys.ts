import { z } from 'zod';

/** When a new API key expires: never, after 30 or 90 days, or at the end of a date (UTC). */
export const ApiKeyExpirySchema = z.union([
  z.literal('never'),
  z.literal('30d'),
  z.literal('90d'),
  z.object({ date: z.iso.date() }),
]);
export type ApiKeyExpiry = z.infer<typeof ApiKeyExpirySchema>;

export const CreateApiKeyBody = z.object({
  name: z.string().trim().min(1).max(60),
  expiresIn: ApiKeyExpirySchema,
});
export type CreateApiKeyBody = z.infer<typeof CreateApiKeyBody>;

/** An API key as the dashboard lists it. Never holds the full key. `id` is `key_…`. */
export const ApiKeyDto = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  expired: z.boolean(),
});
export type ApiKeyDto = z.infer<typeof ApiKeyDto>;

/** `key` is the full key, returned only here, once. */
export const CreateApiKeyResponse = z.object({
  apiKey: ApiKeyDto,
  key: z.string(),
});
export type CreateApiKeyResponse = z.infer<typeof CreateApiKeyResponse>;

export const ListApiKeysResponse = z.object({ items: z.array(ApiKeyDto) });
export type ListApiKeysResponse = z.infer<typeof ListApiKeysResponse>;
