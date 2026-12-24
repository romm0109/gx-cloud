import type {
  BaselineFailure,
  DemoView,
  EngineGraph,
  ReviewerResult,
  TestPlanResult,
} from '@graph-execution-cloud/contracts';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { bytea, inList, nullOrInList } from '../types.js';
import { users } from './accounts.js';
import { createdAt, id, tstz, updatedAt } from './columns.js';
import {
  ACCESS_MODES,
  AUTONOMY_LEVELS,
  PR_SIZES,
  PR_STATES,
  PROVIDERS,
  PUBLISH_STATES,
  RETRY_VERDICTS,
  END_KINDS,
  SANDBOX_JOBS,
  DESTROY_REASONS,
  RUN_STATUSES,
  RUNNER_COMMAND_TYPES,
  SANDBOX_STATUSES,
  SETUP_SOURCES,
  SLICE_STATES,
  TASK_STATES,
  RELAY_RESTART_TO,
  GITHUB_HOLD_REASONS,
} from './enums.js';
import { repos } from './github.js';

export const runs = pgTable(
  'runs',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    prdText: text('prd_text'),
    /**
     * The planner's test cases (`tasks_planned.testCases`), as the runner's `PlannedTestCase`s: a
     * slice sandbox gets its own and its ancestors' in its hello config (R4).
     */
    plannedTestCases: jsonb('planned_test_cases').$type<unknown[]>(),
    prdPath: text('prd_path'),
    provider: text('provider', { enum: PROVIDERS })
      .notNull()
      .default('claude'),
    accessMode: text('access_mode', { enum: ACCESS_MODES }).notNull(),
    autonomy: text('autonomy', { enum: AUTONOMY_LEVELS }).notNull(),
    taskApproval: boolean('task_approval').notNull(),
    /**
     * Whether the run's features were split into stacked slice PRs, as the user's setting was when
     * the run started. Rows from before the column existed were planned sliced with today's rules.
     */
    slicePrs: boolean('slice_prs').notNull().default(true),
    /**
     * How big the planner made the PRs, as the user's setting was when the run started. Rows from
     * before the column existed were planned with today's (smaller) slices.
     */
    prSize: text('pr_size', { enum: PR_SIZES }).notNull().default('smaller'),
    /** The user's models for the run's provider when it was created (a continuation's too). */
    strongModel: text('strong_model').notNull(),
    lightModel: text('light_model').notNull(),
    limits: jsonb('limits').notNull(),
    status: text('status', { enum: RUN_STATUSES })
      .notNull()
      .default('starting'),
    endReason: text('end_reason'),
    endDetail: text('end_detail'),
    /** Who owned the failure: `ours`, `user`, `work` or `none` (null while the run is active). */
    endKind: text('end_kind', { enum: END_KINDS }),
    /** The plain-text cause of the end, secrets redacted. */
    endCause: text('end_cause'),
    /** Set when the user asked to cancel; cleared by a resume. A fact, not a search of the event log. */
    cancelRequestedAt: tstz('cancel_requested_at'),
    /** The status a recovery resumes into, or the one a run left to wait for the user's answer. */
    resumeStatus: text('resume_status', { enum: RUN_STATUSES }),
    /** When the run's current step started: the clock of the step deadlines. */
    stepStartedAt: tstz('step_started_at'),
    computeUsedMs: bigint('compute_used_ms', { mode: 'number' })
      .notNull()
      .default(0),
    computeCountingSince: tstz('compute_counting_since'),
    /** Set once when the run's working hours were refunded (`usage_days`): makes the refund idempotent. */
    hoursRefundedAt: tstz('hours_refunded_at'),
    signInUrl: text('sign_in_url'),
    /** The device code shown with a Codex sign-in link; cleared with `sign_in_url`. */
    signInUserCode: text('sign_in_user_code'),
    signInExpiresAt: tstz('sign_in_expires_at'),
    recoveryCount: integer('recovery_count').notNull().default(0),
    /** Failed login relay probes in a row (Claude subscription runs, R6); reset by a probe that answers. */
    relayFailures: smallint('relay_failures').notNull().default(0),
    checkpointRef: text('checkpoint_ref'),
    /**
     * The runtime versions this run downloaded (`runs/<id>/toolchain.tar.gz`), for its later
     * sandboxes; only this run's sandboxes get it. Deleted when the run ends, whatever its status.
     */
    toolchainRef: text('toolchain_ref'),
    /**
     * The engine task ids merged in the checkpoint at `checkpoint_ref` (its `state.json`). After a
     * recovery, a task merged in `tasks` but not in here lost its work and runs again. Null for a
     * checkpoint saved before this was recorded.
     */
    checkpointMergedTaskIds: jsonb('checkpoint_merged_task_ids').$type<
      string[]
    >(),
    /** The phase the checkpoint at `checkpoint_ref` was saved in. */
    checkpointPhase: text('checkpoint_phase'),
    idempotencyKey: text('idempotency_key'),
    /** The live tester's final verdicts on the test plan (`finished.testPlan`, PRD §7.4), null without one. */
    testPlan: jsonb('test_plan').$type<TestPlanResult>(),
    /** Set when publishing got a GitHub 401, cleared when publishing starts again (run-retry PRD §7.10). */
    githubBlockedAt: tstz('github_blocked_at'),
    /** While `waiting_for_github`: when the hold ends. */
    githubHoldUntil: tstz('github_hold_until'),
    /** Why publishing is held: `github_revoked` (a GitHub 401) or `repo_access_lost` (one repo's access). */
    githubHoldReason: text('github_hold_reason', { enum: GITHUB_HOLD_REASONS }),
    /** The repo's full name (`owner/name`) when `github_hold_reason` is `repo_access_lost`. */
    githubHoldRepo: text('github_hold_repo'),
    /** Since when the run waits for the AI provider: the earliest `waiting_for_ai_since` of its live sandboxes. */
    waitingForAiSince: tstz('waiting_for_ai_since'),
    /**
     * When the AI provider said its usage limit resets (from a 429, 529 or 503 reset header seen by
     * the gateway or the login relay); the latest value wins, never earlier than when it was stored.
     */
    aiResetsAt: tstz('ai_resets_at'),
    /**
     * Set when a Claude subscription run starts its main sandbox again only to relay the login
     * (R6), after waiting for GitHub or when the relay host was gone: the status the run goes back
     * to once signed in, where its held slices and demos start again. Cleared then, or when nobody
     * signed in.
     */
    relayRestartTo: text('relay_restart_to', { enum: RELAY_RESTART_TO }),
    /** While `signing_in` without a link: when the sandbox must have shown one (run-retry PRD §7.11). */
    signInLinkDueAt: tstz('sign_in_link_due_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    endedAt: tstz('ended_at'),
    purgedAt: tstz('purged_at'),
  },
  (t) => [
    unique('runs_user_idempotency_key_unique').on(t.userId, t.idempotencyKey),
    index('runs_user_created_idx').on(t.userId, t.createdAt),
    index('runs_signing_in_expires_idx')
      .on(t.signInExpiresAt)
      .where(sql`status = 'signing_in'`),
    index('runs_waiting_for_github_hold_idx')
      .on(t.githubHoldUntil)
      .where(sql`status = 'waiting_for_github'`),
    check('runs_status_check', inList(t.status, RUN_STATUSES)),
    check('runs_end_kind_check', nullOrInList(t.endKind, END_KINDS)),
    check(
      'runs_resume_status_check',
      nullOrInList(t.resumeStatus, RUN_STATUSES),
    ),
    check('runs_provider_check', inList(t.provider, PROVIDERS)),
    check('runs_access_mode_check', inList(t.accessMode, ACCESS_MODES)),
    check('runs_relay_restart_to_check', nullOrInList(t.relayRestartTo, RELAY_RESTART_TO)),
    check(
      'runs_github_hold_reason_check',
      nullOrInList(t.githubHoldReason, GITHUB_HOLD_REASONS),
    ),
    check('runs_autonomy_check', inList(t.autonomy, AUTONOMY_LEVELS)),
    check('runs_pr_size_check', inList(t.prSize, PR_SIZES)),
  ],
);

export const sandboxes = pgTable(
  'sandboxes',
  {
    id: id(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    generation: smallint('generation').notNull(),
    /** What the sandbox does: the run's `main` one, one per `slice`, one per `demo`. */
    job: text('job', { enum: SANDBOX_JOBS }).notNull().default('main'),
    /** The slice a `slice` or `demo` sandbox works on. */
    sliceId: uuid('slice_id').references((): AnyPgColumn => slices.id, {
      onDelete: 'cascade',
    }),
    /** When the sandbox's current step must be over (R5). */
    stepDeadlineAt: tstz('step_deadline_at'),
    /** How many times this job's sandbox was replaced. */
    restarts: smallint('restarts').notNull().default(0),
    provider: text('provider').notNull().default('docker'),
    providerSandboxId: text('provider_sandbox_id').unique(
      'sandboxes_provider_sandbox_id_unique',
    ),
    /** Where the sandbox's runner log is kept: a file path (docker) or a CloudWatch stream (ecs). */
    logRef: text('log_ref'),
    /** The runner's package version, from `hello`; null for runners that don't send it. */
    runnerVersion: text('runner_version'),
    runTokenHash: bytea('run_token_hash')
      .notNull()
      .unique('sandboxes_run_token_hash_unique'),
    /**
     * SHA-256 of the sandbox's agent token (`gxa_…`): what its agents get in place of the run
     * token. The egress gateway's model routes and proxy take it; the runner API, the git route
     * and the login relay's tunnel don't. Null for sandboxes created before it existed.
     */
    agentTokenHash: bytea('agent_token_hash').unique(
      'sandboxes_agent_token_hash_unique',
    ),
    status: text('status', { enum: SANDBOX_STATUSES })
      .notNull()
      .default('creating'),
    lastSeenAt: tstz('last_seen_at'),
    /** Since when this sandbox waits for the AI provider (5xx, 429, network); null when it doesn't. */
    waitingForAiSince: tstz('waiting_for_ai_since'),
    /**
     * The sandbox's one download window (GitHub and the runtime download hosts, for versions the
     * image lacks): opened by the runner before any repo code runs, closed for good after. A
     * sandbox can open it once, while `downloads_closed_at` is null, and only soon after it starts.
     */
    downloadsOpenedAt: tstz('downloads_opened_at'),
    downloadsClosedAt: tstz('downloads_closed_at'),
    lastEventSeq: bigint('last_event_seq', { mode: 'number' })
      .notNull()
      .default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    destroyedAt: tstz('destroyed_at'),
    /** Who destroyed the sandbox and why (`DESTROY_REASONS`). */
    destroyReason: text('destroy_reason', { enum: DESTROY_REASONS }),
  },
  (t) => [
    unique('sandboxes_run_job_slice_generation_unique')
      .on(t.runId, t.job, t.sliceId, t.generation)
      .nullsNotDistinct(),
    check('sandboxes_status_check', inList(t.status, SANDBOX_STATUSES)),
    check('sandboxes_job_check', inList(t.job, SANDBOX_JOBS)),
    check(
      'sandboxes_destroy_reason_check',
      nullOrInList(t.destroyReason, DESTROY_REASONS),
    ),
  ],
);

/**
 * A sandbox asked for while the cap (`MAX_SANDBOXES`, R5) may be full: granted in `priority`
 * order (0 recovery, 1 started run, 2 new run), oldest first within a priority. Granting inserts
 * the sandbox row and queues `create_sandbox` with `payload` under `job_key`.
 */
export const sandboxRequests = pgTable(
  'sandbox_requests',
  {
    id: id(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    job: text('job', { enum: SANDBOX_JOBS }).notNull().default('main'),
    sliceId: uuid('slice_id').references((): AnyPgColumn => slices.id, {
      onDelete: 'cascade',
    }),
    generation: smallint('generation').notNull(),
    priority: smallint('priority').notNull(),
    /** The `create_sandbox` payload, replayed on grant. */
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    /** The `create_sandbox` job key the request was made with. */
    jobKey: text('job_key').notNull(),
    requestedAt: tstz('requested_at').notNull(),
    grantedAt: tstz('granted_at'),
    cancelledAt: tstz('cancelled_at'),
    /** When this request's wait wrote the `sandbox_queue_long` alert (at most one per hour overall). */
    alertedAt: tstz('alerted_at'),
  },
  (t) => [
    index('sandbox_requests_pending_idx')
      .on(t.priority, t.requestedAt)
      .where(sql`${t.grantedAt} is null and ${t.cancelledAt} is null`),
    index('sandbox_requests_run_idx').on(t.runId),
    check('sandbox_requests_job_check', inList(t.job, SANDBOX_JOBS)),
    check('sandbox_requests_priority_check', sql`${t.priority} in (0, 1, 2)`),
  ],
);

export const runnerCommands = pgTable(
  'runner_commands',
  {
    id: id(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    type: text('type', { enum: RUNNER_COMMAND_TYPES }).notNull(),
    /** The one sandbox the command is for (a `hard_stop` to a slice sandbox); null: any sandbox of the run. */
    sandboxId: uuid('sandbox_id').references((): AnyPgColumn => sandboxes.id, {
      onDelete: 'cascade',
    }),
    payload: jsonb('payload')
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
    ackedAt: tstz('acked_at'),
    /**
     * When the step a `build_slice` / `record_demo` started is over: its `slice_finished` /
     * `demo_finished` came (a Codex subscription run's main sandbox, R4). Acked at once, so
     * `acked_at` doesn't say it.
     */
    finishedAt: tstz('finished_at'),
  },
  (t) => [
    index('runner_commands_unacked_idx')
      .on(t.runId)
      .where(sql`acked_at is null`),
    check('runner_commands_type_check', inList(t.type, RUNNER_COMMAND_TYPES)),
  ],
);

export const runRepos = pgTable(
  'run_repos',
  {
    id: id(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    repoId: uuid('repo_id').references(() => repos.id, {
      onDelete: 'set null',
    }),
    githubRepoId: bigint('github_repo_id', { mode: 'number' }).notNull(),
    fullName: text('full_name').notNull(),
    position: smallint('position').notNull(),
    baseBranch: text('base_branch').notNull(),
    baseSha: text('base_sha').notNull(),
    headBranch: text('head_branch').notNull(),
    finalBaseSha: text('final_base_sha'),
    setupSource: text('setup_source', { enum: SETUP_SOURCES }),
    /** Why the setup couldn't run every test (the runner's `setup_result.problem`). */
    setupProblem: text('setup_problem'),
    /** The tests that already failed on the untouched repo (`BaselineFailure[]`). */
    baselineFailures: jsonb('baseline_failures')
      .$type<BaselineFailure[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    removedFiles: jsonb('removed_files')
      .notNull()
      .default(sql`'[]'::jsonb`),
    prNumber: integer('pr_number'),
    prUrl: text('pr_url'),
    prState: text('pr_state', { enum: PR_STATES }),
    /** The commit gx last pushed to the head branch. */
    pushedSha: text('pushed_sha'),
    /** The latest graph of the repo's engine run (contracts `EngineGraph`), replaced on each `engine_graph` event. */
    engineGraph: jsonb('engine_graph').$type<EngineGraph>(),
    /** The reviewers (engine reviewers file) snapshotted at run creation; null when the repo has no rows. */
    reviewers: jsonb('reviewers'),
    /** The last `review_results` of the repo's engine run. */
    reviewResults: jsonb('review_results').$type<ReviewerResult[]>(),
    /** Why the repo's result isn't done although its tasks are (a failing `must` test case, PRD §7.4). */
    notDoneReason: text('not_done_reason'),
  },
  (t) => [
    unique('run_repos_run_github_repo_unique').on(t.runId, t.githubRepoId),
    check(
      'run_repos_setup_source_check',
      nullOrInList(t.setupSource, SETUP_SOURCES),
    ),
    check('run_repos_pr_state_check', nullOrInList(t.prState, PR_STATES)),
  ],
);

/**
 * A slice of a run (stacked-slices PRD §7.2, run redesign R8): a small piece of the feature that
 * gets its own PR per repo it touches, stacked on its parent slice. Every run has at least one; a
 * one-slice run publishes as a plain run (`gx/<run-id>`).
 */
export const slices = pgTable(
  'slices',
  {
    id: id(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** The slice's number in the run, from 1. */
    seq: smallint('seq').notNull(),
    title: text('title').notNull(),
    /** One paragraph: what a reviewer sees working. */
    summary: text('summary').notNull(),
    /** The slice this one builds on (same run), null for a root slice. */
    parentSliceId: uuid('parent_slice_id').references(
      (): AnyPgColumn => slices.id,
      { onDelete: 'cascade' },
    ),
    state: text('state', { enum: SLICE_STATES }).notNull().default('pending'),
    /** The part of the PRD that belongs to this slice (R8); null on an unsliced run. */
    prdExcerpt: text('prd_excerpt'),
    /** The slice's published demo (contracts `DemoView`), null when it has none. */
    demo: jsonb('demo').$type<DemoView>(),
    /** The random token of the slice demo GIF's public URL (`/media/demo/<token>.gif`). */
    demoGifToken: text('demo_gif_token'),
    /** The slice's `slice_state` reason when it failed (run-retry PRD §7.1). */
    failureReason: text('failure_reason'),
    /** The slice sandbox's latest checkpoint in storage (R11); a replacement restores it (R5). */
    checkpointRef: text('checkpoint_ref'),
    /** The engine task ids merged in that checkpoint. */
    checkpointMergedTaskIds: jsonb('checkpoint_merged_task_ids').$type<
      string[]
    >(),
    /**
     * Set when the slice's sandbox couldn't download the repo because GitHub access was revoked:
     * the slice waits for GitHub (no sandbox, no recovery counted) and starts again on reconnect.
     */
    githubHeldAt: tstz('github_held_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('slices_run_seq_unique').on(t.runId, t.seq),
    uniqueIndex('slices_demo_gif_token_unique').on(t.demoGifToken),
    check('slices_state_check', inList(t.state, SLICE_STATES)),
  ],
);

/** One row per slice per repo it touches: the slice's branch and PR in that repo. */
export const sliceRepos = pgTable(
  'slice_repos',
  {
    id: id(),
    sliceId: uuid('slice_id')
      .notNull()
      .references(() => slices.id, { onDelete: 'cascade' }),
    runRepoId: uuid('run_repo_id')
      .notNull()
      .references(() => runRepos.id, { onDelete: 'cascade' }),
    headBranch: text('head_branch').notNull(),
    /** The parent slice's branch in this repo, or the run repo's base branch for a root slice. */
    baseRef: text('base_ref').notNull(),
    prNumber: integer('pr_number'),
    prUrl: text('pr_url'),
    prState: text('pr_state', { enum: PR_STATES }),
    /** The commit gx last pushed to the slice's head branch. */
    pushedSha: text('pushed_sha'),
    /** The latest graph of the slice's engine run in this repo (contracts `EngineGraph`). */
    engineGraph: jsonb('engine_graph').$type<EngineGraph>(),
    /** The last `review_results` of the slice's engine run. */
    reviewResults: jsonb('review_results').$type<ReviewerResult[]>(),
    /** Why the slice's result in this repo isn't done although its tasks are. */
    notDoneReason: text('not_done_reason'),
    /** The slice's uploaded bundle in this repo (kind `slice_bundle`, run-retry PRD §7.8). */
    bundleKey: text('bundle_key'),
    finalBaseSha: text('final_base_sha'),
    setupFileAdded: boolean('setup_file_added').notNull().default(false),
    /** The verdicts of the slice's own engine run in this repo (`slice_ready`, `slice_finished`), for the run's test plan. */
    testCases: jsonb('test_cases').$type<unknown[]>(),
    /**
     * The files the slice's branch changed against its stack base in this repo (`[{ path, added,
     * deleted }]`, from `slice_ready` / `slice_finished`), for the run metrics. Null when not reported.
     */
    diffFiles: jsonb('diff_files').$type<
      { path: string; added: number; deleted: number }[]
    >(),
    /** Where publishing the slice in this repo stands (`PUBLISH_STATES`), null before it's ready. */
    publishState: text('publish_state', { enum: PUBLISH_STATES }),
    publishError: text('publish_error'),
    /** First GitHub failure of the current publish; cleared when it is published. */
    publishFailingSince: tstz('publish_failing_since'),
    /** How many transient GitHub failures the current publish had (its retry waits); cleared when it is published. */
    publishRetries: smallint('publish_retries').notNull().default(0),
    /** The branch this row's `head_branch` replaced because someone else pushed to it (never force-pushed) or its PR was merged or closed. */
    replacedBranch: text('replaced_branch'),
    /** The files `publish_slice` left out of the slice's commit in this repo (`RemovedFile[]`), for its PR's later descriptions. */
    removedFiles: jsonb('removed_files')
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** When `publish_slice` last published the slice in this repo: the run's last PR is the latest one. */
    publishedAt: tstz('published_at'),
  },
  (t) => [
    unique('slice_repos_slice_run_repo_unique').on(t.sliceId, t.runRepoId),
    check('slice_repos_pr_state_check', nullOrInList(t.prState, PR_STATES)),
    check(
      'slice_repos_publish_state_check',
      nullOrInList(t.publishState, PUBLISH_STATES),
    ),
  ],
);

export const tasks = pgTable(
  'tasks',
  {
    id: id(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    seq: smallint('seq').notNull(),
    engineTaskId: text('engine_task_id').notNull(),
    runRepoId: uuid('run_repo_id')
      .notNull()
      .references(() => runRepos.id, { onDelete: 'cascade' }),
    /** The slice the task belongs to, null on unsliced runs. */
    sliceId: uuid('slice_id').references(() => slices.id, {
      onDelete: 'cascade',
    }),
    title: text('title').notNull(),
    spec: text('spec').notNull(),
    state: text('state', { enum: TASK_STATES })
      .notNull()
      .default('not_started'),
    provider: text('provider').notNull(),
    attempt: smallint('attempt').notNull().default(1),
    activity: text('activity'),
    step: text('step'),
    summary: text('summary'),
    linesAdded: integer('lines_added').notNull().default(0),
    linesDeleted: integer('lines_deleted').notNull().default(0),
    diffFiles: jsonb('diff_files')
      .notNull()
      .default(sql`'[]'::jsonb`),
    transcriptRef: text('transcript_ref'),
    startedAt: tstz('started_at'),
    /** When the long-task warning was written for this attempt (cleared with `started_at`). */
    longWarnedAt: tstz('long_warned_at'),
    finishedAt: tstz('finished_at'),
    /** Why the task failed (≤ 500 chars, redacted, run-retry PRD §7.3). */
    failureCause: text('failure_cause'),
    /** Whether a retry may help (`RETRY_VERDICTS`). */
    retryVerdict: text('retry_verdict', { enum: RETRY_VERDICTS }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('tasks_run_seq_unique').on(t.runId, t.seq),
    unique('tasks_run_engine_task_unique').on(t.runId, t.engineTaskId),
    check('tasks_state_check', inList(t.state, TASK_STATES)),
    check(
      'tasks_retry_verdict_check',
      nullOrInList(t.retryVerdict, RETRY_VERDICTS),
    ),
  ],
);

export const taskDeps = pgTable(
  'task_deps',
  {
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    dependsOnId: uuid('depends_on_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ name: 'task_deps_pk', columns: [t.taskId, t.dependsOnId] }),
    check('task_deps_not_self', sql`${t.taskId} <> ${t.dependsOnId}`),
  ],
);

export type Slice = typeof slices.$inferSelect;
export type NewSlice = typeof slices.$inferInsert;
export type SliceRepo = typeof sliceRepos.$inferSelect;
export type NewSliceRepo = typeof sliceRepos.$inferInsert;

/**
 * A sign-in code the user pasted, kept until the run's runner acknowledges it so a server restart
 * doesn't lose it (R4.1). Encrypted like `agent_credentials`; deleted on acknowledgement or expiry.
 */
export const signInCodes = pgTable(
  'sign_in_codes',
  {
    /** The code's delivery id, set by the caller. */
    id: uuid('id').primaryKey(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    ciphertext: bytea('ciphertext').notNull(),
    keyVersion: integer('key_version').notNull(),
    createdAt: tstz('created_at').notNull(),
    /** `created_at` + 10 min, set by the writer; a cron job deletes the row after it. */
    expiresAt: tstz('expires_at').notNull(),
  },
  (t) => [
    index('sign_in_codes_run_idx').on(t.runId),
    index('sign_in_codes_expires_idx').on(t.expiresAt),
  ],
);

/**
 * One row per Graphile worker process, with its heartbeat (every 30 s, R4.3): jobs locked by a
 * worker whose heartbeat is stale are freed with `forceUnlockWorkers`.
 */
export const workerInstances = pgTable(
  'worker_instances',
  {
    /** The Graphile worker id. */
    workerId: text('worker_id').primaryKey(),
    startedAt: tstz('started_at').notNull(),
    heartbeatAt: tstz('heartbeat_at').notNull(),
  },
  (t) => [index('worker_instances_heartbeat_idx').on(t.heartbeatAt)],
);

export type SignInCode = typeof signInCodes.$inferSelect;
export type NewSignInCode = typeof signInCodes.$inferInsert;
export type SandboxRequest = typeof sandboxRequests.$inferSelect;
export type WorkerInstance = typeof workerInstances.$inferSelect;
export type NewWorkerInstance = typeof workerInstances.$inferInsert;
