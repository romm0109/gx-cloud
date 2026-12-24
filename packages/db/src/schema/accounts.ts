import {
  boolean,
  check,
  integer,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { bytea, citext, inList } from '../types.js';
import { createdAt, id, tstz, updatedAt } from './columns.js';
import {
  APPROVAL_STATES,
  AUTONOMY_LEVELS,
  CREDENTIAL_PROVIDERS,
  CREDENTIAL_STATUSES,
  IDENTITY_PROVIDERS,
  PR_SIZES,
  PROVIDERS,
} from './enums.js';

export const users = pgTable(
  'users',
  {
    id: id(),
    email: citext('email').notNull().unique('users_email_unique'),
    /** Null for an account that signed up with Google and hasn't set a password. */
    passwordHash: text('password_hash'),
    emailVerifiedAt: tstz('email_verified_at'),
    /**
     * `pending` until the owner approves the sign-up, while `SIGNUP_APPROVAL_EMAIL` is set;
     * without it, sign-ups start `approved` and `pending` ones count as approved too.
     */
    approval: text('approval', { enum: APPROVAL_STATES })
      .notNull()
      .default('approved'),
    /** When the user accepted the Terms of Service and Privacy Policy at sign-up, and which version. */
    termsAcceptedAt: tstz('terms_accepted_at'),
    termsVersion: text('terms_version'),
    sessionsValidAfter: tstz('sessions_valid_after').notNull().defaultNow(),
    /** The provider new runs use unless the coding agent asks for another one. */
    defaultProvider: text('default_provider', { enum: PROVIDERS })
      .notNull()
      .default('claude'),
    /** Each provider's strong model (our agents) and light model (the engine's task agents). */
    claudeStrongModel: text('claude_strong_model')
      .notNull()
      .default('claude-opus-5-5'),
    claudeLightModel: text('claude_light_model')
      .notNull()
      .default('claude-sonnet-5-5'),
    codexStrongModel: text('codex_strong_model')
      .notNull()
      .default('gpt-6.2-sol'),
    codexLightModel: text('codex_light_model').notNull().default('gpt-6-luna'),
    defaultAutonomy: text('default_autonomy', { enum: AUTONOMY_LEVELS })
      .notNull()
      .default('ask'),
    defaultTaskApproval: boolean('default_task_approval')
      .notNull()
      .default(false),
    /** Whether the planner splits each feature into stacked slice PRs; snapshotted on each run as `runs.slice_prs`. */
    slicePrs: boolean('slice_prs').notNull().default(true),
    /** How big the planner makes the PRs while `slice_prs` is on; snapshotted as `runs.pr_size`. */
    prSize: text('pr_size', { enum: PR_SIZES }).notNull().default('bigger'),
    plan: text('plan').notNull().default('free'),
    timezone: text('timezone'),
    /** When the user first finished or dismissed the tour; null until then. */
    suspendedAt: tstz('suspended_at'),
    /** When the user's hour balance started counting (first grant); null until then. */
    balanceSince: tstz('balance_since'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      'users_default_autonomy_check',
      inList(t.defaultAutonomy, AUTONOMY_LEVELS),
    ),
    check('users_pr_size_check', inList(t.prSize, PR_SIZES)),
    check('users_approval_check', inList(t.approval, APPROVAL_STATES)),
    check(
      'users_default_provider_check',
      inList(t.defaultProvider, PROVIDERS),
    ),
  ],
);

export const apiKeys = pgTable('api_keys', {
  id: id(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  prefix: text('prefix').notNull(),
  keyHash: bytea('key_hash').notNull().unique('api_keys_key_hash_unique'),
  expiresAt: tstz('expires_at'),
  lastUsedAt: tstz('last_used_at'),
  createdAt: createdAt(),
});

export const agentCredentials = pgTable(
  'agent_credentials',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider', { enum: CREDENTIAL_PROVIDERS }).notNull(),
    kind: text('kind').notNull().default('api_key'),
    ciphertext: bytea('ciphertext').notNull(),
    encryptionKeyVersion: integer('encryption_key_version').notNull(),
    hint: text('hint').notNull(),
    status: text('status', { enum: CREDENTIAL_STATUSES })
      .notNull()
      .default('valid'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('agent_credentials_user_provider_unique').on(t.userId, t.provider),
    check(
      'agent_credentials_provider_check',
      inList(t.provider, CREDENTIAL_PROVIDERS),
    ),
    check(
      'agent_credentials_status_check',
      inList(t.status, CREDENTIAL_STATUSES),
    ),
  ],
);

/** A sign-in identity at an outside provider. Found by `(provider, subject)`, never by email. */
export const userIdentities = pgTable(
  'user_identities',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider', { enum: IDENTITY_PROVIDERS }).notNull(),
    subject: text('subject').notNull(),
    /** The provider's email, for display only. */
    email: text('email').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('user_identities_provider_subject_unique').on(t.provider, t.subject),
    unique('user_identities_user_provider_unique').on(t.userId, t.provider),
    check(
      'user_identities_provider_check',
      inList(t.provider, IDENTITY_PROVIDERS),
    ),
  ],
);
