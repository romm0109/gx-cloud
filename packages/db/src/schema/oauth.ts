import {
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from './accounts.js';
import { createdAt, tstz } from './columns.js';

/**
 * `oidc-provider`'s state (clients, grants, tokens, codes, interactions, sessions): one
 * key-value store per model, written by the adapter in `apps/server/src/modules/oauth`.
 */
export const oidcPayloads = pgTable(
  'oidc_payloads',
  {
    /** The library's model name: `Client`, `Grant`, `AccessToken`, … */
    model: text('model').notNull(),
    id: text('id').notNull(),
    payload: jsonb('payload').notNull(),
    grantId: text('grant_id'),
    uid: text('uid'),
    userCode: text('user_code'),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: tstz('expires_at'),
    consumedAt: tstz('consumed_at'),
    /** `Grant` rows only. */
    lastUsedAt: tstz('last_used_at'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.model, t.id] }),
    index('oidc_payloads_grant_idx').on(t.model, t.grantId),
    index('oidc_payloads_uid_idx').on(t.model, t.uid),
    index('oidc_payloads_user_code_idx').on(t.model, t.userCode),
    index('oidc_payloads_user_idx').on(t.model, t.userId),
    index('oidc_payloads_expires_idx').on(t.expiresAt),
  ],
);
