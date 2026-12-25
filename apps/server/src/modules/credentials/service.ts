import {
  ANTHROPIC_KEY_RE,
  anthropicKeyHint,
  OPENAI_KEY_RE,
  openaiKeyHint,
  PROVIDER_BILLER,
  type AnthropicCredentialDto,
  type CredentialsResponse,
  type OpenAICredentialDto,
  type ProviderBiller,
} from '@graph-execution-cloud/contracts';
import { agentCredentials, type Db, type Tx } from '@graph-execution-cloud/db';
import { and, eq, sql } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import type { Crypto } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { openaiUnreachable } from '../../providers/openai/index.js';

/**
 * The user's own API keys, one for each company that bills a provider (data model §3
 * `agent_credentials`: `anthropic` for Claude, `openai` for Codex). A key is stored
 * encrypted, never returned and never logged; only the hint is shown.
 */

export type AccessMode = 'api_key' | 'subscription';

type CredentialRow = typeof agentCredentials.$inferSelect;

export const invalidKeyFormat = () =>
  new AppError(
    400,
    'invalid_anthropic_key_format',
    'That doesn’t look like an Anthropic API key. It starts with sk-ant-.',
  );
export const invalidOpenAIKeyFormat = () =>
  new AppError(
    400,
    'invalid_openai_key_format',
    'That doesn’t look like an OpenAI API key. It starts with sk-.',
  );
const keyRejected = () =>
  new AppError(
    400,
    'anthropic_key_rejected',
    'Anthropic rejected this key. Check it in the Anthropic Console and paste it again.',
  );
const anthropicUnavailable = () =>
  new AppError(
    502,
    'anthropic_unavailable',
    'We couldn’t reach Anthropic to check the key. Try again in a minute.',
  );

function toDto(row: CredentialRow): AnthropicCredentialDto {
  return {
    hint: row.hint,
    status: row.status,
    addedAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const ownRow = (userId: string, provider: ProviderBiller) =>
  and(
    eq(agentCredentials.userId, userId),
    eq(agentCredentials.provider, provider),
  );

async function findRows(
  db: Db | Tx,
  userId: string,
): Promise<Partial<Record<ProviderBiller, CredentialRow>>> {
  const rows = await db
    .select()
    .from(agentCredentials)
    .where(eq(agentCredentials.userId, userId));
  return Object.fromEntries(rows.map((r) => [r.provider, r]));
}

async function findRow(
  db: Db | Tx,
  userId: string,
  provider: ProviderBiller,
): Promise<CredentialRow | undefined> {
  const [row] = await db
    .select()
    .from(agentCredentials)
    .where(ownRow(userId, provider))
    .limit(1);
  return row;
}

/** Adds the (already checked) key or overwrites the saved one (no history). */
async function storeKey(
  deps: Deps,
  userId: string,
  provider: ProviderBiller,
  key: string,
  hint: string,
): Promise<AnthropicCredentialDto> {
  const { ciphertext, keyVersion } = deps.crypto.encrypt(
    JSON.stringify({ api_key: key }),
  );
  const now = deps.clock.now();
  const values = {
    kind: 'api_key',
    ciphertext,
    encryptionKeyVersion: keyVersion,
    hint,
    status: 'valid' as const,
    updatedAt: now,
  };
  const [row] = await deps.db
    .insert(agentCredentials)
    .values({ userId, provider, createdAt: now, ...values })
    .onConflictDoUpdate({
      target: [agentCredentials.userId, agentCredentials.provider],
      set: values,
    })
    .returning();
  return toDto(row!);
}

/** Checks the key with Anthropic, then adds it or overwrites the saved one. */
export async function saveAnthropicKey(
  deps: Deps,
  userId: string,
  apiKey: string,
): Promise<AnthropicCredentialDto> {
  const key = apiKey.trim();
  const ownModel = Boolean(deps.config.AI_MODEL);
  if (!(ownModel ? /^[\x21-\x7e]+$/ : ANTHROPIC_KEY_RE).test(key))
    throw invalidKeyFormat();

  let verdict: 'valid' | 'invalid';
  try {
    verdict = await deps.anthropic.checkKey(key);
  } catch {
    // Don't pass the error on: it may describe the request.
    throw anthropicUnavailable();
  }
  if (verdict !== 'valid') throw keyRejected();
  return storeKey(
    deps,
    userId,
    'anthropic',
    key,
    ownModel ? `…${key.slice(-4)}` : anthropicKeyHint(key),
  );
}

/** Checks the key with OpenAI (`400 invalid_key`, `502 provider_unreachable`), then adds or overwrites it. */
export async function saveOpenAIKey(
  deps: Deps,
  userId: string,
  apiKey: string,
): Promise<OpenAICredentialDto> {
  const key = apiKey.trim();
  if (!OPENAI_KEY_RE.test(key)) throw invalidOpenAIKeyFormat();

  try {
    await deps.openai.checkKey(key);
  } catch (err) {
    // Only our own errors go on: anything else may describe the request.
    if (err instanceof AppError) throw err;
    throw openaiUnreachable();
  }
  return storeKey(deps, userId, 'openai', key, openaiKeyHint(key));
}

const modeOf = (row: CredentialRow | undefined): AccessMode =>
  row?.status === 'valid' ? 'api_key' : 'subscription';

export async function getCredentials(
  db: Db | Tx,
  userId: string,
): Promise<CredentialsResponse> {
  const rows = await findRows(db, userId);
  return {
    anthropic: rows.anthropic ? toDto(rows.anthropic) : null,
    openai: rows.openai ? toDto(rows.openai) : null,
    defaultAccessMode: {
      claude: modeOf(rows[PROVIDER_BILLER.claude]),
      codex: modeOf(rows[PROVIDER_BILLER.codex]),
    },
  };
}

/** Deletes the key. No key is fine too. */
export async function deleteKey(
  db: Db | Tx,
  userId: string,
  provider: ProviderBiller,
): Promise<void> {
  await db.delete(agentCredentials).where(ownRow(userId, provider));
}

export const deleteAnthropicKey = (db: Db | Tx, userId: string) =>
  deleteKey(db, userId, 'anthropic');
export const deleteOpenAIKey = (db: Db | Tx, userId: string) =>
  deleteKey(db, userId, 'openai');

/** Data model §3: use the user's valid API key for the provider's company if there is one, otherwise the subscription. */
export async function defaultAccessMode(
  db: Db | Tx,
  userId: string,
  provider: ProviderBiller = 'anthropic',
): Promise<AccessMode> {
  const [row] = await db
    .select({ status: agentCredentials.status })
    .from(agentCredentials)
    .where(ownRow(userId, provider))
    .limit(1);
  return row?.status === 'valid' ? 'api_key' : 'subscription';
}

/**
 * Decrypts the key. Only the egress gateway calls this, per request, and never logs it.
 * Null when none or invalid. `crypto` is `deps.crypto`.
 */
export async function getApiKey(
  db: Db | Tx,
  userId: string,
  crypto: Crypto,
  provider: ProviderBiller,
): Promise<string | null> {
  const row = await findRow(db, userId, provider);
  if (!row || row.status !== 'valid') return null;
  const { api_key } = JSON.parse(
    crypto.decrypt(row.ciphertext, row.encryptionKeyVersion),
  ) as { api_key: string };
  return api_key;
}

export const getAnthropicApiKey = (
  db: Db | Tx,
  userId: string,
  crypto: Crypto,
) => getApiKey(db, userId, crypto, 'anthropic');
export const getOpenAIApiKey = (db: Db | Tx, userId: string, crypto: Crypto) =>
  getApiKey(db, userId, crypto, 'openai');

/** Called when the company rejects the key during a run (401). */
export async function markKeyInvalid(
  db: Db | Tx,
  userId: string,
  provider: ProviderBiller,
): Promise<void> {
  await db
    .update(agentCredentials)
    .set({ status: 'invalid', updatedAt: sql`now()` })
    .where(ownRow(userId, provider));
}

export const markAnthropicKeyInvalid = (db: Db | Tx, userId: string) =>
  markKeyInvalid(db, userId, 'anthropic');
export const markOpenAIKeyInvalid = (db: Db | Tx, userId: string) =>
  markKeyInvalid(db, userId, 'openai');
