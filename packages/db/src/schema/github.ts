import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { bytea, inList } from '../types.js';
import { users } from './accounts.js';
import { createdAt, id, tstz, updatedAt } from './columns.js';
import { CONNECTION_STATUSES, REPO_STATUSES } from './enums.js';
import { runs } from './runs.js';

export const githubConnections = pgTable(
  'github_connections',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .unique('github_connections_user_id_unique')
      .references(() => users.id, { onDelete: 'cascade' }),
    githubUserId: bigint('github_user_id', { mode: 'number' })
      .notNull()
      .unique('github_connections_github_user_id_unique'),
    githubLogin: text('github_login').notNull(),
    ciphertext: bytea('ciphertext').notNull(),
    encryptionKeyVersion: integer('encryption_key_version').notNull(),
    scopes: text('scopes').array().notNull(),
    status: text('status', { enum: CONNECTION_STATUSES })
      .notNull()
      .default('active'),
    lastCheckedAt: tstz('last_checked_at').notNull().defaultNow(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      'github_connections_status_check',
      inList(t.status, CONNECTION_STATUSES),
    ),
  ],
);

export const repos = pgTable(
  'repos',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    githubRepoId: bigint('github_repo_id', { mode: 'number' }).notNull(),
    fullName: text('full_name').notNull(),
    isPrivate: boolean('is_private').notNull(),
    defaultBaseBranch: text('default_base_branch'),
    allowedHosts: text('allowed_hosts')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    status: text('status', { enum: REPO_STATUSES }).notNull().default('active'),
    lastCheckedAt: tstz('last_checked_at').notNull().defaultNow(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('repos_user_github_repo_unique').on(t.userId, t.githubRepoId),
    check('repos_allowed_hosts_max', sql`cardinality(${t.allowedHosts}) <= 10`),
    check('repos_status_check', inList(t.status, REPO_STATUSES)),
  ],
);

export const repoSecrets = pgTable(
  'repo_secrets',
  {
    id: id(),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    ciphertext: bytea('ciphertext').notNull(),
    encryptionKeyVersion: integer('encryption_key_version').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('repo_secrets_repo_name_unique').on(t.repoId, t.name),
    check('repo_secrets_name_format', sql`${t.name} ~ '^[A-Z_][A-Z0-9_]*$'`),
  ],
);

export const repoReviewers = pgTable(
  'repo_reviewers',
  {
    id: id(),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    reviewerId: text('reviewer_id').notNull(),
    name: text('name').notNull(),
    instructions: text('instructions').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    block: text('block', { enum: ['advice', 'block'] })
      .notNull()
      .default('advice'),
    files: text('files')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    repoFile: text('repo_file').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('repo_reviewers_repo_reviewer_unique').on(t.repoId, t.reviewerId),
    check('repo_reviewers_block_check', inList(t.block, ['advice', 'block'])),
  ],
);

export const repoSetups = pgTable('repo_setups', {
  repoId: uuid('repo_id')
    .primaryKey()
    .references(() => repos.id, { onDelete: 'cascade' }),
  spec: jsonb('spec').notNull(),
  specVersion: integer('spec_version').notNull(),
  createdByRunId: uuid('created_by_run_id').references(() => runs.id, {
    onDelete: 'set null',
  }),
  lastSucceededAt: tstz('last_succeeded_at').notNull().defaultNow(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});
