import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { inList, nullOrInList } from '../types.js';
import { createdAt, id, tstz, updatedAt } from './columns.js';
import {
  AGENT_CALL_SOURCES,
  AGENT_ROLES,
  MERGE_KINDS,
  MERGE_OUTCOMES,
  RETRY_VERDICTS,
} from './enums.js';
import { runRepos, runs, sandboxes, slices, tasks } from './runs.js';

/**
 * Run metrics for the evaluation harness (`docs/prd/eval-metrics.md`). Each table cascades with
 * its run and is deleted by `purge_old_data` with the run's other rows.
 */

/** One agent CLI call's token usage: one of our own agents (`runner`) or an engine agent (`engine`). */
export const agentCalls = pgTable(
  'agent_calls',
  {
    id: id(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** The sandbox that reported it. */
    sandboxId: uuid('sandbox_id').references(() => sandboxes.id, {
      onDelete: 'set null',
    }),
    sliceId: uuid('slice_id').references(() => slices.id, {
      onDelete: 'cascade',
    }),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    runRepoId: uuid('run_repo_id').references(() => runRepos.id, {
      onDelete: 'cascade',
    }),
    /** The runner's key for the call: a repeated event is a no-op. */
    callKey: text('call_key').notNull(),
    role: text('role', { enum: AGENT_ROLES }).notNull(),
    source: text('source', { enum: AGENT_CALL_SOURCES }).notNull(),
    provider: text('provider').notNull(),
    model: text('model'),
    /** Input tokens not read from the cache (Codex's `input_tokens` minus its cached input). */
    inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
    outputTokens: bigint('output_tokens', { mode: 'number' })
      .notNull()
      .default(0),
    cacheReadTokens: bigint('cache_read_tokens', { mode: 'number' })
      .notNull()
      .default(0),
    cacheWriteTokens: bigint('cache_write_tokens', { mode: 'number' })
      .notNull()
      .default(0),
    /** The CLI's own cost estimate (Claude's `total_cost_usd`); null when it gave none. */
    costUsd: doublePrecision('cost_usd'),
    durationMs: integer('duration_ms'),
    turns: integer('turns'),
    ok: boolean('ok').notNull().default(true),
    /** When the runner reported it (the server's clock). */
    finishedAt: tstz('finished_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('agent_calls_run_key_unique').on(t.runId, t.callKey),
    index('agent_calls_task_idx').on(t.taskId),
    check('agent_calls_role_check', inList(t.role, AGENT_ROLES)),
    check('agent_calls_source_check', inList(t.source, AGENT_CALL_SOURCES)),
    check(
      'agent_calls_tokens_check',
      sql`${t.inputTokens} >= 0 and ${t.outputTokens} >= 0 and ${t.cacheReadTokens} >= 0 and ${t.cacheWriteTokens} >= 0`,
    ),
  ],
);

/** One merge of a run: whether it conflicted, the files, and whether the resolver fixed it. */
export const runMerges = pgTable(
  'run_merges',
  {
    id: id(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    sandboxId: uuid('sandbox_id').references(() => sandboxes.id, {
      onDelete: 'set null',
    }),
    sliceId: uuid('slice_id').references(() => slices.id, {
      onDelete: 'cascade',
    }),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    runRepoId: uuid('run_repo_id').references(() => runRepos.id, {
      onDelete: 'cascade',
    }),
    /** The runner's key for the merge: the same key again updates the row. */
    mergeKey: text('merge_key').notNull(),
    kind: text('kind', { enum: MERGE_KINDS }).notNull(),
    sourceRef: text('source_ref'),
    targetRef: text('target_ref'),
    conflicted: boolean('conflicted').notNull(),
    conflictedFiles: jsonb('conflicted_files')
      .$type<string[]>()
      .notNull()
      .default([]),
    outcome: text('outcome', { enum: MERGE_OUTCOMES }).notNull(),
    resolverAttempts: smallint('resolver_attempts').notNull().default(0),
    /** Why it failed (redacted). */
    detail: text('detail'),
    startedAt: tstz('started_at'),
    finishedAt: tstz('finished_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('run_merges_run_key_unique').on(t.runId, t.mergeKey),
    check('run_merges_kind_check', inList(t.kind, MERGE_KINDS)),
    check('run_merges_outcome_check', inList(t.outcome, MERGE_OUTCOMES)),
  ],
);

/**
 * One attempt of a task (a task that ends not done restarts, up to 3 attempts): when it ran,
 * how it ended and why it failed. `tasks.failure_cause` keeps only the latest cause.
 */
export const taskAttempts = pgTable(
  'task_attempts',
  {
    id: id(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    attempt: smallint('attempt').notNull(),
    startedAt: tstz('started_at'),
    finishedAt: tstz('finished_at'),
    /** The task state the attempt ended in; null while it runs. */
    outcome: text('outcome'),
    failureCause: text('failure_cause'),
    retryVerdict: text('retry_verdict', { enum: RETRY_VERDICTS }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('task_attempts_task_attempt_unique').on(t.taskId, t.attempt),
    index('task_attempts_run_idx').on(t.runId),
    check(
      'task_attempts_retry_verdict_check',
      nullOrInList(t.retryVerdict, RETRY_VERDICTS),
    ),
  ],
);
