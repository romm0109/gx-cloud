import { z } from 'zod';
import { AccessMode } from './credentials.js';
import { DemoResult } from './demo.js';
import { EngineGraph } from './engine-graph.js';
import { ReviewerResult } from './reviewers.js';
import { Evidence } from './evidence.js';
import { AgentCallSource, AgentRole, ChangedFile, MergeKind, MergeOutcome } from './metrics.js';
import { Provider } from './providers.js';
import { SliceState, TaskState } from './runs.js';
import { AutonomySchema, PrSizeSchema } from './settings.js';
import { BaselineFailure, SetupSpec } from './setup.js';
import { TestPlanCaseResult, TestPlanResult } from './test-plan.js';

/**
 * The runner protocol (implementation guide §10): the runner always calls the server,
 * at `/runner/v1/*`, with `Authorization: Bearer <run token>`.
 */

/* ---------------- Hello: the run's configuration ---------------- */

export const HelloRequest = z.object({
  generation: z.number().int().min(1),
  /** The runner's package version (R6); older runners don't send it. */
  runnerVersion: z.string().min(1).max(64).optional(),
});
export type HelloRequest = z.infer<typeof HelloRequest>;

export const RunnerRepoConfig = z.object({
  runRepoId: z.uuid(),
  fullName: z.string(),
  baseBranch: z.string(),
  baseSha: z.string(),
  headBranch: z.string(),
  savedSetup: SetupSpec.nullable(),
  /** The tests that already failed on the untouched repo, found by the main sandbox's setup (R7). */
  baselineFailures: z.array(BaselineFailure).default([]),
  /** Where the main sandbox's setup came from (R7); the setup agent's gets a `.gx/setup.json` in the first slice's PR. */
  setupSource: z.enum(['repo_file', 'saved', 'agent']).nullable().default(null),
  /** Decrypted test secrets. Only ever sent in the hello response. */
  secrets: z.record(z.string(), z.string()),
  allowedHosts: z.array(z.string()),
  /** The engine reviewers file `{ reviewers: [...] }`; null when the repo has no reviewer rows. */
  reviewers: z.unknown().nullable().default(null),
});
export type RunnerRepoConfig = z.infer<typeof RunnerRepoConfig>;

export const PlannedTask = z.object({
  engineTaskId: z.string(),
  runRepoId: z.string(),
  title: z.string(),
  spec: z.string(),
  dependsOn: z.array(z.string()),
  /** The slice the task belongs to (`seq`), on sliced runs (stacked-slices PRD §7.4). */
  sliceSeq: z.number().int().min(1).optional(),
  /** The task's number in the whole run (1-based), when the sandbox holds only part of the run's tasks (a slice sandbox). */
  num: z.number().int().min(1).optional(),
});
export type PlannedTask = z.infer<typeof PlannedTask>;

/** What a sandbox does (R4): the run's `main` one, one per `slice`, one per `demo`. */
export const SandboxJob = z.enum(['main', 'slice', 'demo']);
export type SandboxJob = z.infer<typeof SandboxJob>;

/** A test case the planner made, as a slice sandbox gets it (R8). */
export const PlannedTestCaseConfig = z.object({
  id: z.string(),
  title: z.string(),
  steps: z.array(z.string()),
  expected: z.string(),
  /** The repo the case checks, or null for a joint case that checks several repos together. */
  runRepoId: z.string().nullable(),
  /** The slice (`seq`) whose behaviour the case checks. */
  slice: z.number().int().min(1).optional(),
});
export type PlannedTestCaseConfig = z.infer<typeof PlannedTestCaseConfig>;

/**
 * What a slice sandbox builds (R4): the slice, its tasks, its part of the PRD, its test cases and
 * its ancestors' (re-run as before), and the base per repo: the run's base SHA, or the code bundle
 * of the nearest ancestor that changed the repo (`bases`).
 */
export const SliceJobConfig = z.object({
  seq: z.number().int().min(1),
  /** How many slices the run has; 1 is a plain run, whose progress has no slice wording (R8). */
  sliceCount: z.number().int().min(1).optional(),
  title: z.string(),
  summary: z.string(),
  /** The slice's goals, requirements and tests (R8); absent: the whole PRD. */
  prdExcerpt: z.string().optional(),
  /** The run repo ids the slice touches. */
  repos: z.array(z.string()),
  parentSeq: z.number().int().nullable(),
  /** Every ancestor, nearest first, as stand-ins that already passed; `repos` holds only the repos whose base is its bundle. */
  ancestors: z.array(
    z.object({
      seq: z.number().int().min(1),
      title: z.string(),
      summary: z.string(),
      parentSeq: z.number().int().nullable(),
      repos: z.array(z.string()),
    }),
  ),
  tasks: z.array(PlannedTask),
  testCases: z.array(PlannedTestCaseConfig),
  /** Per repo that stacks on an ancestor: the download URL of that ancestor's code bundle. */
  bases: z.array(
    z.object({
      runRepoId: z.string(),
      sliceSeq: z.number().int().min(1),
      url: z.string(),
    }),
  ),
});
export type SliceJobConfig = z.infer<typeof SliceJobConfig>;

/**
 * What a demo sandbox records (R13): the passed slice, its part of the PRD, the download URL of
 * its code bundle per repo it changed (with the parent slice's bundle when the slice stacks on
 * one there, so the demo counts only the slice's own changes), and the demo's budget.
 */
export const DemoJobConfig = z.object({
  seq: z.number().int().min(1),
  /** How many slices the run has; 1 is a plain run, whose progress has no slice wording (R8). */
  sliceCount: z.number().int().min(1).optional(),
  title: z.string(),
  summary: z.string(),
  /** The slice's goals, requirements and tests (R8); absent: the whole PRD. */
  prdExcerpt: z.string().optional(),
  repos: z.array(
    z.object({
      runRepoId: z.string(),
      /** The slice's own bundle (its branch on the run's base). */
      url: z.string(),
      /** The nearest ancestor slice that changed the repo, and its bundle; absent: the run's base. */
      parent: z.object({ sliceSeq: z.number().int().min(1), url: z.string() }).optional(),
    }),
  ),
  /** The slice's tasks, with the engine's last summary of each, for the demo agent. */
  tasks: z.array(PlannedTask.extend({ summary: z.string().nullable() })).default([]),
  /** The longest the demo may record, in ms. */
  budgetMs: z.number().int().min(0),
});
export type DemoJobConfig = z.infer<typeof DemoJobConfig>;

export const RunnerConfig = z.object({
  /** What this sandbox does; `main` (sign-in, setup, planning) when absent. */
  job: SandboxJob.default('main'),
  /** Set on a `slice` job. */
  slice: SliceJobConfig.optional(),
  /** Set on a `demo` job. */
  demo: DemoJobConfig.optional(),
  /** API id, `run_…` */
  runId: z.string(),
  generation: z.number().int().min(1),
  title: z.string(),
  prd: z.string(),
  prdPath: z.string().nullable(),
  accessMode: AccessMode,
  autonomy: AutonomySchema,
  taskApproval: z.boolean(),
  /** Whether to split the work into stacked slice PRs: the value the run started with; the planner follows it. */
  slicePrs: z.boolean(),
  /** How big the planner makes the PRs while `slicePrs` is on: the value the run started with. */
  prSize: PrSizeSchema,
  /** The coding agent the run works with. */
  provider: Provider,
  /** The model of our agents: PRD checker, setup, planner, arbiter, demo, joint tester. */
  strongModel: z.string(),
  /** The model of the engine's task agents. */
  lightModel: z.string(),
  limits: z.object({
    agentsAtOnce: z.number().int(),
    answerWindowMs: z.number(),
  }),
  repos: z.array(RunnerRepoConfig),
  /**
   * Set after a recovery when the run has a checkpoint: the work folder to restore, and the
   * engine task ids the server holds as merged (they're kept; the rest start again).
   */
  restore: z
    .object({
      checkpointUrl: z.string(),
      mergedEngineTaskIds: z.array(z.string()).default([]),
    })
    .nullable(),
  /**
   * The runtime versions an earlier sandbox of this run downloaded (Node, Python, Java, Ruby
   * versions the image lacks): a `tar.gz` of mise install folders, unpacked before setup. Only
   * this run's sandboxes get it, and it's deleted when the run ends. Null when there's none.
   */
  toolchainUrl: z.string().nullable().default(null),
  /**
   * Set when the user cancelled with finished work before this sandbox took over (PRD 7.12,
   * 7.13): the runner restores the checkpoint, skips sign-in, setup, planning and the tasks,
   * and publishes only the merged work (`finished` with `user_cancelled`).
   */
  cancelRequested: z.boolean().optional(),
  gateway: z.object({
    anthropicBaseUrl: z.string().nullable(),
    /** The gateway's OpenAI API base for Codex runs; always null for now. */
    openaiBaseUrl: z.string().nullable(),
    gitBaseUrl: z.string(),
    proxyUrl: z.string(),
  }),
  /**
   * The login relay (R6), set only for the main sandbox of a Claude subscription run: it opens
   * `<gateway>/relay/v1/tunnel` and calls `upstreamUrl` (Anthropic's API) for the slice and
   * demo sandboxes, adding the Claude login it holds.
   */
  relay: z.object({ upstreamUrl: z.string() }).nullable().optional(),
  /** When the AI provider said its usage limit resets (ISO, `runs.ai_resets_at`); null or absent when unknown. */
  aiResetsAt: z.string().nullable().optional(),
});
export type RunnerConfig = z.infer<typeof RunnerConfig>;

/* ---------------- Shared pieces ---------------- */

export { EngineGraph };

/** The largest `engine_graph` event the server takes (its JSON), 512 KB. */
export const MAX_ENGINE_GRAPH_BYTES = 512 * 1024;

/**
 * A slice of a sliced run's plan (stacked-slices PRD §7.3, §7.4): a small piece of the feature
 * with its own PR per repo, stacked on its parent slice. `repos` are the run repo ids of its tasks.
 */
export const PlannedSlice = z.object({
  seq: z.number().int().min(1),
  title: z.string(),
  summary: z.string(),
  parentSeq: z.number().int().nullable(),
  repos: z.array(z.string()),
  /** The slice's part of the PRD: its goals, requirements and tests (R8). Absent: the whole PRD. */
  prdExcerpt: z.string().optional(),
});
export type PlannedSlice = z.infer<typeof PlannedSlice>;

/** A slice's result in one repo, in a sliced run's `finished` (stacked-slices PRD §7.4). */
export const FinishedSliceRepo = z.object({
  sliceSeq: z.number().int().min(1),
  runRepoId: z.string(),
  bundleKey: z.string().nullable(),
  setupFileAdded: z.boolean(),
  /**
   * The base commit the slice's branch stacks on in this repo when it is a root there: always the
   * run's start base. Absent when the slice has no branch.
   */
  finalBaseSha: z.string().optional(),
  /**
   * The verdicts of the slice's own engine run in this repo: its cases and the ancestors' cases
   * it re-ran (each with its `slice`), and the joint ones. Absent when it tested none.
   */
  testCases: z.array(TestPlanCaseResult).optional(),
  /**
   * The files the slice's branch changed against its stack base in this repo (run metrics,
   * `docs/prd/eval-metrics.md`). Absent from older runners.
   */
  files: z.array(ChangedFile).max(5000).optional(),
});
export type FinishedSliceRepo = z.infer<typeof FinishedSliceRepo>;

export const QuestionOption = z.object({
  id: z.string(),
  label: z.string(),
  detail: z.string(),
  recommended: z.boolean(),
});
export type QuestionOption = z.infer<typeof QuestionOption>;

export const RUNNER_PHASES = [
  'setting_up',
  'planning',
  'waiting_for_you',
  'running',
  'opening_prs',
] as const;
export const QUESTION_KINDS = [
  'clarify',
  'escalation',
  'approval',
  'follow_up',
] as const;
export const DECISION_ACTIONS = [
  'continue_as_planned',
  'adjust_plan',
  'drop_tasks',
  'waive_cases',
  'assumption',
  'other',
] as const;
/** Why a run ended partly done (the same values as `END_REASONS`). */
export const FINISH_REASONS = [
  'compute_limit',
  'user_cancelled',
] as const;
export type FinishReason = (typeof FINISH_REASONS)[number];
export const ESCALATION_CATEGORIES = ['plan', 'spec', 'code'] as const;
export const CHECKPOINT_REASONS = ['periodic', 'pause', 'final'] as const;
/** The phase a checkpoint was saved in, where a recovery picks the run up again. */
export const CHECKPOINT_PHASES = [
  'setting_up',
  'planning',
  'running',
  'opening_prs',
] as const;
export type CheckpointPhase = (typeof CHECKPOINT_PHASES)[number];

export const DecisionAction = z.enum(DECISION_ACTIONS);
export type DecisionAction = z.infer<typeof DecisionAction>;

export const EscalationCategory = z.enum(ESCALATION_CATEGORIES);
export type EscalationCategory = z.infer<typeof EscalationCategory>;

/** A change to the run's tasks, decided by the arbiter or the user. `repo` is the repo's full name. */
export const PlanChange = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('add'),
    engineTaskId: z.string(),
    title: z.string(),
    spec: z.string(),
    repo: z.string(),
    dependsOn: z.array(z.string()),
  }),
  z.object({
    op: z.literal('edit'),
    engineTaskId: z.string(),
    title: z.string().optional(),
    spec: z.string().optional(),
    /** Replaces the task's dependencies (a task that isn't merged yet). */
    dependsOn: z.array(z.string()).optional(),
  }),
  z.object({ op: z.literal('remove'), engineTaskId: z.string() }),
]);
export type PlanChange = z.infer<typeof PlanChange>;

/* ---------------- Events (runner → server) ---------------- */

const ev = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.object({ type: z.literal(type), ...shape });

export const RunnerEvent = z.discriminatedUnion('type', [
  ev('phase', { phase: z.enum(RUNNER_PHASES) }),
  /** The sign-in link; a Codex device sign-in also gives the one-time code the user enters there. */
  ev('sign_in_url', {
    url: z.string(),
    userCode: z.string().min(1).max(64).optional(),
  }),
  ev('signed_in', {}),
  /** A plain sentence for the run page's Activity feed, e.g. "Installing dependencies". */
  ev('progress', { message: z.string().trim().min(1).max(300) }),
  ev('clone_done', { runRepoId: z.string() }),
  ev('setup_result', {
    runRepoId: z.string(),
    source: z.enum(['repo_file', 'saved', 'agent']),
    ok: z.boolean(),
    spec: SetupSpec.nullable(),
    problem: z.string().nullable(),
    /** The tests that already failed on the untouched repo (they don't fail a validation run). */
    baselineFailures: z.array(BaselineFailure).max(1000).default([]),
  }),
  ev('question_opened', {
    questionId: z.uuid(),
    kind: z.enum(QUESTION_KINDS),
    escalationId: z.uuid().nullable(),
    parentQuestionId: z.uuid().nullable(),
    prompt: z.string(),
    reason: z.string(),
    evidence: z.array(Evidence).nullable(),
    options: z
      .array(QuestionOption)
      .min(2)
      .max(4)
      .refine(
        (o) => o.filter((x) => x.recommended).length === 1,
        'Exactly one option must be recommended.',
      ),
    recommendationReason: z.string(),
    blocksEngineTaskIds: z.array(z.string()),
  }),
  ev('decision_made', {
    decisionId: z.uuid(),
    decidedBy: z.enum(['arbiter', 'user']),
    escalationId: z.uuid().nullable(),
    questionId: z.uuid().nullable(),
    action: DecisionAction,
    summary: z.string(),
    reasoning: z.string(),
    guidance: z.string().nullable(),
    planChanges: z.array(PlanChange),
  }),
  /** `slices`: the plan's slices, on sliced runs (stacked-slices PRD §7.4). */
  ev('tasks_planned', {
    tasks: z.array(PlannedTask),
    replaces: z.boolean(),
    slices: z.array(PlannedSlice).optional(),
    /** The planner's test cases, kept for the slice sandboxes (R4). */
    testCases: z.array(PlannedTestCaseConfig).optional(),
  }),
  /** A slice changed state (stacked-slices PRD §7.4); `reason` says why it failed or was skipped. */
  ev('slice_state', {
    sliceSeq: z.number().int().min(1),
    state: SliceState,
    reason: z.string().optional(),
  }),
  ev('task_state', {
    engineTaskId: z.string(),
    state: TaskState,
    summary: z.string().nullable(),
    attempt: z.number().int().optional(),
  }),
  /**
   * The latest graph of the repo's engine run; replaces the one stored before. `sliceSeq`: the
   * slice's engine run in that repo, on sliced runs (stored on the `slice_repos` row).
   */
  ev('engine_graph', {
    runRepoId: z.string(),
    graph: EngineGraph,
    sliceSeq: z.number().int().min(1).optional(),
  }),
  /** The reviewers' results of the repo's engine run (last one wins). */
  ev('review_results', {
    runRepoId: z.string(),
    sliceSeq: z.number().int().min(1).optional(),
    reviewers: z.array(ReviewerResult).max(50),
  }),
  ev('task_activity', {
    engineTaskId: z.string(),
    activity: z.string().nullable(),
    /** The task's current step (`Coding`, `Running the checks round 1`, ...): kept on the task and added to the Activity feed once per change. */
    step: z.string().nullable().optional(),
  }),
  ev('task_diff', {
    engineTaskId: z.string(),
    linesAdded: z.number().int(),
    linesDeleted: z.number().int(),
    files: z.array(
      z.object({
        path: z.string(),
        added: z.number().int(),
        deleted: z.number().int(),
      }),
    ),
  }),
  /** `key`: the object storage key of the uploaded transcript. */
  ev('task_transcript', { engineTaskId: z.string(), key: z.string() }),
  ev('escalation_opened', {
    escalationId: z.uuid(),
    engineTaskId: z.string(),
    category: EscalationCategory,
    reason: z.string(),
    evidence: z.array(Evidence),
  }),
  ev('escalation_resolved', {
    escalationId: z.uuid(),
    outcome: z.enum(['resolved', 'dropped']),
    /** Set when the runner resolved it on its own, e.g. `drop_tasks` after the question expired. */
    action: z.enum(DECISION_ACTIONS).optional(),
    summary: z.string().optional(),
  }),
  /** Every remaining task waits on the user. */
  ev('idle', {}),
  /**
   * `reason`: `pause` before the sandbox is paused (the server then pauses it), `periodic`
   * while tasks run, `final` at the end of the wrap-up.
   */
  ev('checkpoint_saved', {
    key: z.string(),
    reason: z.enum(CHECKPOINT_REASONS).default('periodic'),
    phase: z.enum(CHECKPOINT_PHASES).optional(),
    savedAt: z.string().optional(),
    /** The engine task ids merged in this checkpoint. A recovery runs any other merged task again. */
    mergedEngineTaskIds: z.array(z.string()).optional(),
    /** The checkpoint's size in bytes, when known (run-retry PRD §7.11). */
    sizeBytes: z.number().int().min(0).optional(),
  }),
  /**
   * The run's work is over (PRD 6.7, 6.8). `reason` explains a partial run; `bundleKey` is
   * null when the repo has no changes against its base.
   */
  ev('finished', {
    outcome: z.enum(['done', 'partial']),
    /** Why a partial run stopped early, when it did. */
    reason: z.enum(FINISH_REASONS).optional(),
    /** Engine task ids of the tasks that aren't done. */
    notDone: z.array(z.string()),
    repos: z.array(
      z.object({
        runRepoId: z.string(),
        bundleKey: z.string().nullable(),
        finalBaseSha: z.string(),
        setupFileAdded: z.boolean(),
        /**
         * Set when the repo's result isn't done although its tasks are: an open `must` test case
         * failure (PRD §7.4), for example `Test case TP-2 failed: …`.
         */
        notDoneReason: z.string().optional(),
      }),
    ),
    /** Each slice's result per repo it touches, on sliced runs (stacked-slices PRD §7.4). */
    slices: z.array(FinishedSliceRepo).optional(),
    /** The live tester's final verdicts on the test plan (PRD §7.4); absent without a test plan. */
    testPlan: TestPlanResult.optional(),
  }),
  /**
   * A demo sandbox's result (R13): the demo of the passed slice `sliceSeq`, recorded or skipped
   * with its reason. `repos` is kept empty: a slice's demo commits no `.gx/demo.md`.
   */
  ev('demo_finished', {
    demo: DemoResult,
    sliceSeq: z.number().int().min(1),
    repos: z
      .array(z.object({ runRepoId: z.string(), demoFileKey: z.string().nullable() }))
      .default([]),
  }),
  /**
   * Why a task failed (≤ 500 chars, redacted by the server) and whether retrying it may help
   * (run-retry PRD §7.3).
   */
  ev('task_failure', {
    engineTaskId: z.string(),
    cause: z.string().min(1).max(500),
    verdict: z
      .enum(['likely_to_work', 'unlikely_to_help', 'unclear'])
      .nullable(),
  }),
  /**
   * A slice passed and its branches are bundled and uploaded (kind `slice_bundle`), so its PRs can
   * open while the run still builds (run-retry PRD §7.8). Sent before its `slice_state` `passed`.
   */
  ev('slice_ready', {
    sliceSeq: z.number().int().min(1),
    repos: z.array(FinishedSliceRepo),
  }),
  /**
   * A slice sandbox's job is over (R4): the slice `passed` or `failed`, and each repo's result
   * (a failed slice's merged tasks are bundled for its draft PR). Sent last, before the runner
   * exits; the server destroys the sandbox and builds the slice's children.
   */
  ev('slice_finished', {
    sliceSeq: z.number().int().min(1),
    state: z.enum(['passed', 'failed']),
    reason: z.string().optional(),
    repos: z.array(FinishedSliceRepo),
  }),
  /**
   * The main sandbox's job is over (R4): planning is done. In API key mode it exits and the server
   * destroys it; in Claude subscription mode it stays up as the login relay (R6) until the run ends.
   */
  ev('job_finished', {}),
  /** The AI provider doesn't answer (5xx, 429, network); the sandbox waits for it. `status` and `step` are for logs. */
  ev('ai_waiting', {
    status: z.number().int().optional(),
    step: z.string().max(100).optional(),
  }),
  /** The AI provider answers again after an `ai_waiting`. */
  ev('ai_resumed', {}),
  /**
   * The AI provider answered 429, 529 or 503 through the login relay (R6); `resetsAt` (ISO): when
   * it said its limit resets, from its reset headers. The server stores it on the run.
   */
  ev('ai_limit', {
    status: z.number().int(),
    resetsAt: z.iso.datetime({ offset: true }).optional(),
  }),
  /** The AI provider stayed unreachable too long; `waitedMs`: how long the sandbox waited. */
  ev('ai_unavailable', { waitedMs: z.number().int().min(0).optional() }),
  /**
   * One agent CLI call's token usage (run metrics, `docs/prd/eval-metrics.md`): one of our own
   * agents (`source: runner`) or an engine agent (`engine`). `key` is unique within the run: a
   * repeated event is a no-op. `inputTokens` excludes cached input for both providers.
   */
  ev('agent_usage', {
    key: z.string().min(1).max(200),
    role: AgentRole,
    source: AgentCallSource,
    provider: Provider,
    model: z.string().max(200).nullable(),
    engineTaskId: z.string().max(200).optional(),
    sliceSeq: z.number().int().min(1).optional(),
    runRepoId: z.string().max(200).optional(),
    inputTokens: z.number().int().min(0),
    outputTokens: z.number().int().min(0),
    cacheReadTokens: z.number().int().min(0),
    cacheWriteTokens: z.number().int().min(0),
    costUsd: z.number().min(0).nullable(),
    durationMs: z.number().int().min(0).nullable(),
    turns: z.number().int().min(0).nullable(),
    ok: z.boolean(),
  }),
  /**
   * One merge and how it went (run metrics): whether it conflicted, the conflicted files and
   * whether the conflict resolver fixed it. The same `key` again updates the record.
   */
  ev('merge_recorded', {
    key: z.string().min(1).max(200),
    kind: MergeKind,
    runRepoId: z.string().max(200).optional(),
    sliceSeq: z.number().int().min(1).optional(),
    engineTaskId: z.string().max(200).optional(),
    sourceRef: z.string().max(500).nullable(),
    targetRef: z.string().max(500).nullable(),
    conflicted: z.boolean(),
    conflictedFiles: z.array(z.string().max(1000)).max(500),
    outcome: MergeOutcome,
    resolverAttempts: z.number().int().min(0).max(100),
    detail: z.string().max(2000).nullable(),
    startedAt: z.iso.datetime({ offset: true }).optional(),
    finishedAt: z.iso.datetime({ offset: true }).optional(),
  }),
  ev('error', {
    kind: z.enum(['ours', 'user', 'work']),
    /** The step that failed (e.g. `clone`, `setup`, `command:answers`). */
    step: z.string().max(100),
    cause: z.string().max(2000),
    detail: z.string().max(2000).optional(),
  }),
]);
export type RunnerEvent = z.infer<typeof RunnerEvent>;
export type RunnerEventType = RunnerEvent['type'];

export const MAX_EVENTS_PER_BATCH = 200;

/** A numbered batch of events. An empty `events` array is a heartbeat. */
export const EventBatch = z.object({
  seq: z.number().int().min(1),
  events: z.array(RunnerEvent).max(MAX_EVENTS_PER_BATCH),
});
export type EventBatch = z.infer<typeof EventBatch>;

export const OkResponse = z.object({ ok: z.literal(true) });
export type OkResponse = z.infer<typeof OkResponse>;

/* ---------------- Commands (server → runner) ---------------- */

const cmd = <T extends string, P extends z.ZodType>(type: T, payload: P) =>
  z.object({ id: z.string(), type: z.literal(type), payload });

export const RunnerCommand = z.discriminatedUnion('type', [
  cmd(
    'answers',
    z.object({
      answers: z.array(
        z.object({
          questionId: z.string(),
          optionId: z.string().nullish(),
          text: z.string().nullish(),
          /** The answer window ran out: no option or text. */
          expired: z.boolean().optional(),
          /** The window ran out and the server picked the recommended option: an arbiter decision. */
          byExpiry: z.boolean().optional(),
        }),
      ),
    }),
  ),
  cmd(
    'approval',
    z.object({
      questionId: z.string(),
      approved: z.boolean(),
      feedback: z.string().nullable(),
      expired: z.boolean(),
    }),
  ),
  /** `reason`: `compute_limit` when the run used all its compute. */
  cmd('hard_stop', z.object({ reason: z.string() })),
  cmd('cancel', z.object({})),
  cmd('prepare_pause', z.object({})),
  cmd('shutdown', z.object({})),
  /**
   * A Codex subscription run (R4): the main sandbox builds this one slice on its parent's branch and
   * reports `slice_finished` as a slice sandbox would.
   */
  cmd('build_slice', z.object({ sliceSeq: z.number().int().min(1) })),
  /** A Codex subscription run (R13): the main sandbox records this passed slice's demo (`demo_finished`). */
  cmd('record_demo', z.object({ sliceSeq: z.number().int().min(1) })),
  /** Never stored: its `id` is a delivery id. */
  cmd('sign_in_code', z.object({ code: z.string() })),
]);
export type RunnerCommand = z.infer<typeof RunnerCommand>;
export type RunnerCommandType = RunnerCommand['type'];
export type RunnerCommandPayload<T extends RunnerCommandType> = Extract<
  RunnerCommand,
  { type: T }
>['payload'];

/** The command types stored as `runner_commands` rows (everything but `sign_in_code`). */
export type StoredRunnerCommandType = Exclude<
  RunnerCommandType,
  'sign_in_code'
>;

/**
 * The body of `POST /runner/v1/commands/signin:<deliveryId>/ack`: whether Claude Code accepted
 * the sign-in code. `message` never holds the code.
 */
export const SignInCodeAck = z.object({
  ok: z.boolean(),
  message: z.string().max(2000).optional(),
});
export type SignInCodeAck = z.infer<typeof SignInCodeAck>;

export const CommandsQuery = z.object({
  wait: z.coerce.number().int().min(0).max(30).default(30),
});
export type CommandsQuery = z.infer<typeof CommandsQuery>;

export const CommandsResponse = z.object({
  commands: z.array(RunnerCommand),
  /** When the AI provider said the run's usage limit resets (ISO, `runs.ai_resets_at`); null when unknown. */
  aiResetsAt: z.string().nullable().optional(),
  /** The server's clock when it answered (ISO), to compare `aiResetsAt` with. */
  now: z.string().optional(),
});
export type CommandsResponse = z.infer<typeof CommandsResponse>;

/* ---------------- Uploads ---------------- */

export const UPLOAD_KINDS = [
  'checkpoint',
  'bundle',
  'transcript',
  'demo_video',
  'demo_gif',
  'demo_manifest',
  'demo_file',
  // A passed slice's branches, uploaded before `slice_ready` (run-retry PRD §7.8).
  'slice_bundle',
  // The runtime versions this run downloaded (`toolchainUrl`): only while the sandbox's download
  // window is open, before any repo code ran.
  'toolchain',
] as const;

export const UploadRequest = z
  .object({
    kind: z.enum(UPLOAD_KINDS),
    runRepoId: z.string().optional(),
    engineTaskId: z.string().optional(),
    /** `demo_video`, `demo_gif`: the video's position in the demo's `videos` (a GIF without it is the first video's). */
    index: z.number().int().min(0).optional(),
    /** `demo_video`, `demo_gif`, `demo_manifest`: the slice whose demo it is (a sliced run). */
    sliceSeq: z.number().int().min(1).optional(),
  })
  .refine((b) => b.kind !== 'demo_video' || b.index !== undefined, {
    message: 'Give the index of the demo video.',
    path: ['index'],
  });
export type UploadRequest = z.infer<typeof UploadRequest>;

export const UploadResponse = z.object({ url: z.string(), key: z.string() });
export type UploadResponse = z.infer<typeof UploadResponse>;

/**
 * `POST /runner/v1/downloads/close`: ends the sandbox's download window, for good. `saved`: the
 * runner uploaded the run's runtime versions (kind `toolchain`) while the window was open.
 */
export const DownloadsCloseRequest = z.object({ saved: z.boolean().default(false) });
export type DownloadsCloseRequest = z.infer<typeof DownloadsCloseRequest>;
