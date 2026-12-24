import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { inList, nullOrInList } from '../types.js';
import { createdAt, id, tstz } from './columns.js';
import {
  ANSWER_SOURCES,
  DECIDERS,
  DECISION_ACTIONS,
  ESCALATION_CATEGORIES,
  ESCALATION_STATUSES,
  QUESTION_KINDS,
  QUESTION_STATUSES,
} from './enums.js';
import { runs, sandboxes, tasks } from './runs.js';

export const escalations = pgTable(
  'escalations',
  {
    id: id(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** The escalated task; null for a review step's escalation (`node`). */
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    /** The engine node of a review step that escalated (e.g. `@fixer`); null for a task's. */
    node: text('node'),
    category: text('category', { enum: ESCALATION_CATEGORIES }).notNull(),
    reason: text('reason').notNull(),
    evidence: jsonb('evidence')
      .notNull()
      .default(sql`'[]'::jsonb`),
    status: text('status', { enum: ESCALATION_STATUSES })
      .notNull()
      .default('reviewing'),
    createdAt: createdAt(),
    resolvedAt: tstz('resolved_at'),
  },
  (t) => [
    check(
      'escalations_category_check',
      inList(t.category, ESCALATION_CATEGORIES),
    ),
    check('escalations_status_check', inList(t.status, ESCALATION_STATUSES)),
    check(
      'escalations_task_or_node',
      sql`${t.taskId} is not null or ${t.node} is not null`,
    ),
  ],
);

export const questions = pgTable(
  'questions',
  {
    id: id(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: QUESTION_KINDS }).notNull(),
    /** The sandbox that asked: its answer goes back to that one (a run has several, R4). */
    sandboxId: uuid('sandbox_id').references((): AnyPgColumn => sandboxes.id, {
      onDelete: 'set null',
    }),
    escalationId: uuid('escalation_id').references(() => escalations.id, {
      onDelete: 'cascade',
    }),
    parentQuestionId: uuid('parent_question_id').references(
      (): AnyPgColumn => questions.id,
      {
        onDelete: 'cascade',
      },
    ),
    reaskedFromId: uuid('reasked_from_id').references(
      (): AnyPgColumn => questions.id,
      {
        onDelete: 'set null',
      },
    ),
    prompt: text('prompt').notNull(),
    reason: text('reason').notNull(),
    evidence: jsonb('evidence'),
    options: jsonb('options').notNull(),
    recommendationReason: text('recommendation_reason').notNull(),
    status: text('status', { enum: QUESTION_STATUSES })
      .notNull()
      .default('open'),
    expiresAt: tstz('expires_at').notNull(),
    answerOptionId: text('answer_option_id'),
    answerText: text('answer_text'),
    answeredVia: text('answered_via', { enum: ANSWER_SOURCES }),
    answeredAt: tstz('answered_at'),
    createdAt: createdAt(),
  },
  (t) => [
    index('questions_run_idx').on(t.runId),
    index('questions_open_expires_idx')
      .on(t.expiresAt)
      .where(sql`status = 'open'`),
    check('questions_kind_check', inList(t.kind, QUESTION_KINDS)),
    check('questions_status_check', inList(t.status, QUESTION_STATUSES)),
    check(
      'questions_answered_via_check',
      nullOrInList(t.answeredVia, ANSWER_SOURCES),
    ),
    check(
      'questions_options_count',
      sql`jsonb_array_length(${t.options}) between 2 and 4`,
    ),
    check(
      'questions_escalation_required',
      sql`${t.kind} <> 'escalation' or ${t.escalationId} is not null`,
    ),
  ],
);

export const questionBlocks = pgTable(
  'question_blocks',
  {
    questionId: uuid('question_id')
      .notNull()
      .references(() => questions.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({
      name: 'question_blocks_pk',
      columns: [t.questionId, t.taskId],
    }),
  ],
);

export const decisions = pgTable(
  'decisions',
  {
    id: id(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    escalationId: uuid('escalation_id').references(() => escalations.id, {
      onDelete: 'cascade',
    }),
    questionId: uuid('question_id').references(() => questions.id, {
      onDelete: 'cascade',
    }),
    decidedBy: text('decided_by', { enum: DECIDERS }).notNull(),
    action: text('action', { enum: DECISION_ACTIONS }).notNull(),
    summary: text('summary').notNull(),
    reasoning: text('reasoning').notNull(),
    guidance: text('guidance'),
    planChanges: jsonb('plan_changes')
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [
    index('decisions_run_idx').on(t.runId),
    check('decisions_decided_by_check', inList(t.decidedBy, DECIDERS)),
    check('decisions_action_check', inList(t.action, DECISION_ACTIONS)),
  ],
);

export const runEvents = pgTable(
  'run_events',
  {
    id: bigint('id', { mode: 'number' })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    data: jsonb('data')
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [index('run_events_run_id_idx').on(t.runId, t.id)],
);
