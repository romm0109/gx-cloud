import {
  bigint,
  check,
  date,
  index,
  integer,
  pgTable,
  smallint,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { inList } from '../types.js';
import { users } from './accounts.js';
import { createdAt, id, tstz, updatedAt } from './columns.js';
import { HOUR_GRANT_KINDS, LEDGER_ENTRIES } from './enums.js';
import { runs } from './runs.js';

export const usageLedger = pgTable(
  'usage_ledger',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    runId: uuid('run_id').references(() => runs.id, { onDelete: 'set null' }),
    entry: text('entry', { enum: LEDGER_ENTRIES }).notNull(),
    amount: smallint('amount').notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    reason: text('reason'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('usage_ledger_run_entry_unique').on(t.runId, t.entry),
    index('usage_ledger_user_day_idx').on(t.userId, t.day),
    check('usage_ledger_entry_check', inList(t.entry, LEDGER_ENTRIES)),
    check('usage_ledger_amount_check', sql`${t.amount} in (1, -1)`),
  ],
);

/**
 * How long each run worked on each UTC day (`ms`); a refunded run's rows carry the refund.
 * Deleting a run keeps its rows with `run_id` null, so the hours it used stay used.
 */
export const usageDays = pgTable(
  'usage_days',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    runId: uuid('run_id').references(() => runs.id, { onDelete: 'set null' }),
    /** The UTC day, `YYYY-MM-DD`. */
    day: date('day', { mode: 'string' }).notNull(),
    ms: integer('ms').notNull().default(0),
    refundReason: text('refund_reason'),
    refundedAt: tstz('refunded_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('usage_days_run_day_unique').on(t.runId, t.day),
    index('usage_days_user_day_idx').on(t.userId, t.day),
    check('usage_days_ms_check', sql`${t.ms} >= 0`),
  ],
);

/** Working hours granted to a user (`ms`, negative to take back): the trial and admin grants. */
export const hourGrants = pgTable(
  'hour_grants',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: HOUR_GRANT_KINDS }).notNull(),
    ms: bigint('ms', { mode: 'number' }).notNull(),
    reason: text('reason'),
    createdAt: createdAt(),
  },
  (t) => [
    index('hour_grants_user_idx').on(t.userId),
    check('hour_grants_kind_check', inList(t.kind, HOUR_GRANT_KINDS)),
  ],
);

/** One free trial per GitHub account, kept after the claiming user is deleted (`user_id` null). */
export const trialClaims = pgTable('trial_claims', {
  githubUserId: bigint('github_user_id', { mode: 'number' }).primaryKey(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  claimedAt: tstz('claimed_at').notNull().defaultNow(),
});
