import { z } from 'zod';
import { RetryVerdict, TaskState } from './runs.js';
import { TestPlanCaseResult, TestPlanResult } from './test-plan.js';

/**
 * Run metrics for the evaluation harness (`docs/prd/eval-metrics.md`): what a run cost (time,
 * tokens) and what it did (slices, tasks, merges, decisions, outcome), as raw facts. Read with
 * `GET /api/v1/runs/:runId/metrics` or the MCP tool `get_run_metrics`.
 */

/** Bumped on any change a reader must know about; fields are only added within a version. */
export const METRICS_SCHEMA_VERSION = 1;

/**
 * Who an agent call worked for. Our own agents (`source: 'runner'`): `setup` to `joint_fixer`.
 * The engine's: `task` (fix rounds included), `merge_resolver`, `fixer`, `reviewer`, `tester`,
 * `summarizer`; `other` for anything else.
 */
export const AGENT_ROLES = [
  'setup',
  'planner',
  'arbiter',
  'conflict_resolver',
  'demo',
  'joint_tester',
  'joint_fixer',
  'task',
  'merge_resolver',
  'fixer',
  'reviewer',
  'tester',
  'summarizer',
  'other',
] as const;
export const AgentRole = z.enum(AGENT_ROLES);
export type AgentRole = z.infer<typeof AgentRole>;

export const AGENT_CALL_SOURCES = ['runner', 'engine'] as const;
export const AgentCallSource = z.enum(AGENT_CALL_SOURCES);
export type AgentCallSource = z.infer<typeof AgentCallSource>;

/**
 * `task_into_integration`: the engine merges a task's branch into its integration branch.
 * `parent_into_slice`: a child slice merges its parent's final branch (`mergeResolving`).
 */
export const MERGE_KINDS = ['task_into_integration', 'parent_into_slice'] as const;
export const MergeKind = z.enum(MERGE_KINDS);
export type MergeKind = z.infer<typeof MergeKind>;

/** `clean`: no conflict. `resolved` / `unresolved`: a conflict the resolver fixed / gave up on. `failed`: another failure. */
export const MERGE_OUTCOMES = ['clean', 'resolved', 'unresolved', 'failed'] as const;
export const MergeOutcome = z.enum(MERGE_OUTCOMES);
export type MergeOutcome = z.infer<typeof MergeOutcome>;

/** One file a task or slice changed. */
export const ChangedFile = z.object({
  path: z.string(),
  added: z.number().int(),
  deleted: z.number().int(),
});
export type ChangedFile = z.infer<typeof ChangedFile>;

/** Summed usage of some agent calls. `costUsd` is null when no call reported a cost. */
export const TokenTotals = z.object({
  calls: z.number().int().min(0),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  cacheReadTokens: z.number().int().min(0),
  cacheWriteTokens: z.number().int().min(0),
  costUsd: z.number().min(0).nullable(),
  /** The sum of the calls' durations that are known. */
  durationMs: z.number().int().min(0),
});
export type TokenTotals = z.infer<typeof TokenTotals>;

export const AgentCallMetrics = z.object({
  role: AgentRole,
  source: AgentCallSource,
  provider: z.string(),
  model: z.string().nullable(),
  taskSeq: z.number().int().nullable(),
  sliceSeq: z.number().int().nullable(),
  repo: z.string().nullable(),
  /** Input tokens that weren't read from the cache (for both providers). */
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  cacheReadTokens: z.number().int().min(0),
  cacheWriteTokens: z.number().int().min(0),
  costUsd: z.number().min(0).nullable(),
  durationMs: z.number().int().min(0).nullable(),
  turns: z.number().int().min(0).nullable(),
  ok: z.boolean(),
  finishedAt: z.string(),
});
export type AgentCallMetrics = z.infer<typeof AgentCallMetrics>;

/** One stretch of the run in a status, from the run's status changes. */
export const StepTime = z.object({
  status: z.string(),
  startedAt: z.string(),
  /** Null while the run is still in it. */
  endedAt: z.string().nullable(),
  ms: z.number().int().min(0),
});
export type StepTime = z.infer<typeof StepTime>;

export const SandboxTime = z.object({
  job: z.string(),
  sliceSeq: z.number().int().nullable(),
  generation: z.number().int(),
  createdAt: z.string(),
  destroyedAt: z.string().nullable(),
  ms: z.number().int().min(0),
  destroyReason: z.string().nullable(),
});
export type SandboxTime = z.infer<typeof SandboxTime>;

export const SliceRepoMetrics = z.object({
  repo: z.string(),
  headBranch: z.string(),
  baseRef: z.string(),
  prUrl: z.string().nullable(),
  prNumber: z.number().int().nullable(),
  prState: z.string().nullable(),
  /** The commit gx last pushed to the branch. */
  headSha: z.string().nullable(),
  publishState: z.string().nullable(),
  /** The slice's branch against its stack base in this repo; null when the runner didn't report it. */
  files: z.array(ChangedFile).nullable(),
  testCases: z.array(TestPlanCaseResult).nullable(),
});
export type SliceRepoMetrics = z.infer<typeof SliceRepoMetrics>;

export const SliceMetrics = z.object({
  seq: z.number().int(),
  title: z.string(),
  summary: z.string(),
  parentSeq: z.number().int().nullable(),
  state: z.string(),
  failureReason: z.string().nullable(),
  /** The first time the slice went `running`, and when it last passed, failed or was skipped. */
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  ms: z.number().int().min(0).nullable(),
  taskSeqs: z.array(z.number().int()),
  tokens: TokenTotals,
  repos: z.array(SliceRepoMetrics),
});
export type SliceMetrics = z.infer<typeof SliceMetrics>;

export const TaskAttemptMetrics = z.object({
  attempt: z.number().int(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  ms: z.number().int().min(0).nullable(),
  /** The state the attempt ended in; null while it runs. */
  outcome: z.string().nullable(),
  failureCause: z.string().nullable(),
  retryVerdict: RetryVerdict.nullable(),
});
export type TaskAttemptMetrics = z.infer<typeof TaskAttemptMetrics>;

export const TaskMetrics = z.object({
  id: z.string(),
  seq: z.number().int(),
  engineTaskId: z.string(),
  title: z.string(),
  sliceSeq: z.number().int().nullable(),
  repo: z.string(),
  dependsOn: z.array(z.number().int()),
  state: TaskState,
  attempt: z.number().int(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  ms: z.number().int().min(0).nullable(),
  linesAdded: z.number().int(),
  linesDeleted: z.number().int(),
  files: z.array(ChangedFile),
  failureCause: z.string().nullable(),
  retryVerdict: RetryVerdict.nullable(),
  attempts: z.array(TaskAttemptMetrics),
  tokens: TokenTotals,
});
export type TaskMetrics = z.infer<typeof TaskMetrics>;

export const MergeMetrics = z.object({
  kind: MergeKind,
  repo: z.string().nullable(),
  sliceSeq: z.number().int().nullable(),
  taskSeq: z.number().int().nullable(),
  sourceRef: z.string().nullable(),
  targetRef: z.string().nullable(),
  conflicted: z.boolean(),
  conflictedFiles: z.array(z.string()),
  outcome: MergeOutcome,
  resolverAttempts: z.number().int().min(0),
  detail: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
});
export type MergeMetrics = z.infer<typeof MergeMetrics>;

/**
 * Who made a call. `arbiter` and `user` as stored in `decisions`; `timeout`: a question's answer
 * window ran out; `runner`: gx's own rules (a task's automatic restart, a slice skipped).
 */
export const METRIC_DECIDERS = ['arbiter', 'user', 'timeout', 'runner'] as const;
export const Decider = z.enum(METRIC_DECIDERS);
export type Decider = z.infer<typeof Decider>;

export const EscalationMetrics = z.object({
  id: z.string(),
  taskSeq: z.number().int().nullable(),
  category: z.string(),
  reason: z.string(),
  status: z.string(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
});

export const QuestionMetrics = z.object({
  id: z.string(),
  kind: z.string(),
  escalationId: z.string().nullable(),
  prompt: z.string(),
  reason: z.string(),
  status: z.string(),
  answerOptionId: z.string().nullable(),
  answeredVia: z.string().nullable(),
  createdAt: z.string(),
  answeredAt: z.string().nullable(),
  expiresAt: z.string(),
  blocksTaskSeqs: z.array(z.number().int()),
});

export const DecisionMetrics = z.object({
  id: z.string(),
  decidedBy: Decider,
  action: z.string(),
  summary: z.string(),
  reasoning: z.string(),
  escalationId: z.string().nullable(),
  questionId: z.string().nullable(),
  planChanges: z.array(z.unknown()),
  createdAt: z.string(),
});

/** A task started again after a failed attempt. */
export const RetryMetrics = z.object({
  taskSeq: z.number().int(),
  attempt: z.number().int(),
  decidedBy: Decider,
  /** The previous attempt's failure cause, when known. */
  reason: z.string().nullable(),
  at: z.string().nullable(),
});

export const STOP_KINDS = [
  'task_not_done',
  'task_dropped',
  'slice_failed',
  'slice_skipped',
] as const;

/** A task or slice that was given up on. */
export const StopMetrics = z.object({
  kind: z.enum(STOP_KINDS),
  taskSeq: z.number().int().nullable(),
  sliceSeq: z.number().int().nullable(),
  decidedBy: Decider,
  reason: z.string().nullable(),
  at: z.string().nullable(),
});

export const PrMetrics = z.object({
  repo: z.string(),
  sliceSeq: z.number().int(),
  branch: z.string(),
  prUrl: z.string().nullable(),
  prNumber: z.number().int().nullable(),
  prState: z.string().nullable(),
  headSha: z.string().nullable(),
  publishState: z.string().nullable(),
});

export const RunMetrics = z.object({
  schemaVersion: z.literal(METRICS_SCHEMA_VERSION),
  runId: z.string(),
  title: z.string(),
  status: z.string(),
  /** The run's data was purged (30 days after it ended): the lists are empty. */
  purged: z.boolean(),
  provider: z.string(),
  accessMode: z.string(),
  autonomy: z.string(),
  models: z.object({ strong: z.string(), light: z.string() }),
  createdAt: z.string(),
  endedAt: z.string().nullable(),
  planning: z.object({
    slicePrs: z.boolean(),
    prSize: z.string(),
    taskApproval: z.boolean(),
    sliceCount: z.number().int(),
    taskCount: z.number().int(),
  }),
  time: z.object({
    /** From the run's creation to its end (or now, while it is active). */
    wallMs: z.number().int().min(0),
    /** The working time the run was billed for (`usage_days`). */
    computeMs: z.number().int().min(0),
    steps: z.array(StepTime),
    msByStatus: z.record(z.string(), z.number().int().min(0)),
    sandboxes: z.array(SandboxTime),
  }),
  tokens: z.object({
    total: TokenTotals,
    byRole: z.record(z.string(), TokenTotals),
    byModel: z.record(z.string(), TokenTotals),
    calls: z.array(AgentCallMetrics),
  }),
  slices: z.array(SliceMetrics),
  tasks: z.array(TaskMetrics),
  merges: z.array(MergeMetrics),
  arbitration: z.object({
    escalations: z.array(EscalationMetrics),
    questions: z.array(QuestionMetrics),
    decisions: z.array(DecisionMetrics),
    retries: z.array(RetryMetrics),
    stops: z.array(StopMetrics),
  }),
  outcome: z.object({
    status: z.string(),
    endReason: z.string().nullable(),
    endKind: z.string().nullable(),
    endCause: z.string().nullable(),
    endDetail: z.string().nullable(),
    refunded: z.boolean(),
    testPlan: TestPlanResult.nullable(),
    repos: z.array(
      z.object({ repo: z.string(), baseBranch: z.string(), baseSha: z.string() }),
    ),
    prs: z.array(PrMetrics),
  }),
  /** What this answer can't contain for this run, in plain sentences. */
  gaps: z.array(z.string()),
});
export type RunMetrics = z.infer<typeof RunMetrics>;

export interface GetRunMetricsResponse {
  metrics: RunMetrics;
}

/** The MCP tool `get_run_metrics`'s input. */
export const GetRunMetricsInput = { runId: z.string().min(1) };
