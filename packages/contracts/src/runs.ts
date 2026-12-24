import { z } from 'zod';
import { AccessMode } from './credentials.js';
import { DemoView } from './demo.js';
import { EngineGraph } from './engine-graph.js';
import { Provider } from './providers.js';
import { ReviewerBlock, ReviewerResult } from './reviewers.js';
import { AutonomySchema, PrSizeSchema } from './settings.js';
import { BaselineFailure } from './setup.js';
import { TestPlanResult } from './test-plan.js';

/** Runs as the dashboard and the coding agent see them (data model §5, PRD 6.2). */

export const RUN_STATUSES = [
  // A new run waiting for a free sandbox slot (PRD R5): it holds the user's run slot, no clock
  // runs and nothing is charged.
  'queued',
  'starting',
  'signing_in',
  'setting_up',
  'planning',
  'waiting_for_you',
  'running',
  'recovering',
  'opening_prs',
  // GitHub refused the user's token (publishing, or a slice downloading the repo): waiting for the
  // user to reconnect. Neither active nor ended.
  'waiting_for_github',
  'done',
  'partial',
  'cancelled',
  'failed',
] as const;
export const RunStatus = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof RunStatus>;

export const ACTIVE_RUN_STATUSES = [
  'queued',
  'starting',
  'signing_in',
  'setting_up',
  'planning',
  'waiting_for_you',
  'running',
  'recovering',
  'opening_prs',
] as const satisfies readonly RunStatus[];

/** The statuses whose sandboxes still work: the active ones. */
export const LIVE_RUN_STATUSES = [
  ...ACTIVE_RUN_STATUSES,
] as const satisfies readonly RunStatus[];

/** Neither active (no run slot) nor ended: waiting for GitHub to publish or to build again. */
export const HOLDING_RUN_STATUSES = [
  'waiting_for_github',
] as const satisfies readonly RunStatus[];

/** Where publishing a slice repo stands. */
export const PUBLISH_STATES = [
  'pending',
  'published',
  'retrying',
  'waiting_for_github',
  'failed',
] as const;
export const PublishState = z.enum(PUBLISH_STATES);
export type PublishState = z.infer<typeof PublishState>;

/** Whether a failed task's retry may help (the runner's verdict, run-retry PRD §7.3). */
export const RETRY_VERDICTS = [
  'likely_to_work',
  'unlikely_to_help',
  'unclear',
] as const;
export const RetryVerdict = z.enum(RETRY_VERDICTS);
export type RetryVerdict = z.infer<typeof RetryVerdict>;

export const ENDED_RUN_STATUSES = [
  'done',
  'partial',
  'cancelled',
  'failed',
] as const satisfies readonly RunStatus[];

export const END_REASONS = [
  'compute_limit',
  'user_cancelled',
  'sign_in_timeout',
  'approval_expired',
  'github_revoked',
  'setup_failed',
  'internal_error',
  'account_deleted',
  'ai_unavailable',
  'repo_access_lost',
  'out_of_hours',
] as const;
export const EndReason = z.enum(END_REASONS);
export type EndReason = z.infer<typeof EndReason>;

/** Same values as `AUTONOMY_LEVELS` (settings) and `AccessMode` (credentials). */
export const AUTONOMY = AutonomySchema.options;
export const ACCESS_MODES = AccessMode.options;

export const TASK_STATES = [
  'not_started',
  'running',
  'validating',
  'merging',
  'merged',
  'escalated',
  'dropped',
  'not_done',
] as const;
export const TaskState = z.enum(TASK_STATES);
export type TaskState = z.infer<typeof TaskState>;

/** A slice's state on a sliced run (stacked-slices PRD §7.2). */
export const SLICE_STATES = [
  'pending',
  'running',
  'testing',
  'recovering',
  'passed',
  'failed',
  'skipped',
] as const;
export const SliceState = z.enum(SLICE_STATES);
export type SliceState = z.infer<typeof SliceState>;

export const MAX_PRD_BYTES = 200_000;
const byteLength = (s: string) => new TextEncoder().encode(s).length;

export const StartRunRepoInput = z.object({
  fullName: z
    .string()
    .regex(/^[\w.-]+\/[\w.-]+$/, 'Use the owner/name form, like acme/api.'),
  baseBranch: z.string().min(1).max(255).optional(),
});
export type StartRunRepoInput = z.infer<typeof StartRunRepoInput>;

export const StartRunInput = z
  .object({
    prd: z
      .string()
      .min(1)
      .refine((s) => byteLength(s) <= MAX_PRD_BYTES, 'The PRD is over 200 KB'),
    prdPath: z.string().max(500).optional(),
    repos: z.array(StartRunRepoInput).min(1),
    autonomy: AutonomySchema.optional(),
    taskApproval: z.boolean().optional(),
    /** Whether the planner splits the work into stacked PRs; the user's setting when absent. */
    slicePrs: z.boolean().optional(),
    /** How big the PRs are while slicing is on; the user's setting when absent. */
    prSize: PrSizeSchema.optional(),
    accessMode: AccessMode.optional(),
    /** The coding agent the run uses; the user's default provider when absent. */
    provider: Provider.optional(),
    idempotencyKey: z.string().min(1).max(200).optional(),
    /** Start even with less than 1 hour of working time left (after a `low_hours` refusal). */
    acceptLowHours: z.boolean().optional(),
    /**
     * This run's strong and light models, each one of the provider's listed models; the user's
     * settings for any that is left out. For comparing models run by run (gx-evals).
     */
    models: z
      .object({
        strong: z.string().min(1).max(100).optional(),
        light: z.string().min(1).max(100).optional(),
      })
      .optional(),
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.repos.forEach((r, i) => {
      const key = r.fullName.toLowerCase();
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['repos', i, 'fullName'],
          message: `${r.fullName} is listed twice.`,
        });
      }
      seen.add(key);
    });
  });
export type StartRunInput = z.infer<typeof StartRunInput>;

/**
 * A run's compute (PRD 7.11). `usedMs` is worked out when the request is answered; while
 * `counting`, it grows by the time since. A run has no compute limit of its own: the hour
 * balance of the account bounds it.
 */
export const ComputeView = z.object({
  usedMs: z.number(),
  counting: z.boolean(),
  /** `get_run_status` only: the balance left now plus what this run has used. */
  limitMs: z.number().optional(),
});
export type ComputeView = z.infer<typeof ComputeView>;

/** One reviewer a run has on a repo: its engine node id (`@reviewer`, `@tester`, `@<id>`) and whether it blocks. */
export const RunReviewerView = z.object({
  id: z.string(),
  nodeId: z.string(),
  name: z.string(),
  block: ReviewerBlock,
});
export type RunReviewerView = z.infer<typeof RunReviewerView>;

/**
 * `reviewers`, `reviewResults` and `repoSettingsPath`: the run detail fills `reviewers` (from the
 * run's snapshot) and `reviewResults`; run lists and other summaries send `[]` and `null`
 * because they don't load those jsonb columns.
 */
export const RunRepoView = z.object({
  fullName: z.string(),
  baseBranch: z.string(),
  /** Null on a sliced run: its branches are in `sliceBranches`. */
  headBranch: z.string().nullable(),
  /** A sliced run's branch per non-skipped slice touching the repo; absent or null otherwise. */
  sliceBranches: z
    .array(z.object({ sliceSeq: z.number(), headBranch: z.string() }))
    .nullable()
    .optional(),
  /** The repo's PR. Null on a sliced run: its PRs, one per slice, are in the run's `prs`. */
  prNumber: z.number().nullable(),
  prUrl: z.string().nullable(),
  prState: z.enum(['draft', 'ready']).nullable(),
  /** The repo's index in the run (the runner's per-repo engine run order). */
  position: z.number(),
  /** The latest graph of the repo's engine run, null before the runner sent one. */
  engineGraph: EngineGraph.nullable(),
  /** Why the repo's result isn't done although its tasks are (a failing `must` test case), else null. */
  notDoneReason: z.string().nullable().optional(),
  /** The tests that already failed on the untouched repo (setup's baseline). */
  baselineFailures: z.array(BaselineFailure).optional(),
  reviewers: z.array(RunReviewerView),
  reviewResults: z.array(ReviewerResult).nullable(),
  /** Where the repo's settings live in the app (`/settings/repos/<owner>/<repo>`). */
  repoSettingsPath: z.string(),
});
export type RunRepoView = z.infer<typeof RunRepoView>;

export const TaskView = z.object({
  id: z.string(), // task_…
  seq: z.number(),
  /** The engine's id of the task, as in the repo's `engineGraph`. */
  engineTaskId: z.string(),
  title: z.string(),
  repo: z.string(),
  state: TaskState,
  blocked: z.boolean(),
  waitingOnSeq: z.number().nullable(),
  deps: z.array(z.number()),
  activity: z.string().nullable(),
  /** The task's current step (`Running the checks round 1`), when the engine reports one. */
  step: z.string().nullable().optional(),
  summary: z.string().nullable(),
  linesAdded: z.number(),
  linesDeleted: z.number(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  /** Why the task failed (≤ 500 chars, redacted), null when it didn't or before it was recorded. */
  failureCause: z.string().nullable(),
});
export type TaskView = z.infer<typeof TaskView>;

export const DiffFile = z.object({
  path: z.string(),
  added: z.number(),
  deleted: z.number(),
});
export type DiffFile = z.infer<typeof DiffFile>;

/** One task with its spec and change stats (`GET /api/v1/runs/:runId/tasks/:taskId`). */
export const TaskDetail = TaskView.extend({
  spec: z.string(),
  attempt: z.number(),
  diffFiles: z.array(DiffFile),
  hasTranscript: z.boolean(),
});
export type TaskDetail = z.infer<typeof TaskDetail>;

export const GetTaskResponse = z.object({ task: TaskDetail });
export type GetTaskResponse = z.infer<typeof GetTaskResponse>;

/** One line of an agent's transcript (secrets already hidden). */
export const TranscriptLine = z.object({
  kind: z.enum(['agent', 'tool', 'shell']),
  text: z.string(),
  added: z.number().optional(),
  source: z.string().optional(),
});
export type TranscriptLine = z.infer<typeof TranscriptLine>;

/** One readable step of a task's transcript, built from the stored raw lines. */
export interface TranscriptStep {
  seq: number;
  source: string;
  kind: 'message' | 'action' | 'thinking' | 'checks' | 'helper' | 'result' | 'note' | 'raw';
  text: string;
  status?: 'running' | 'ok' | 'error';
  added?: number;
  deleted?: number;
  output?: string;
  outputTruncated?: boolean;
  children?: TranscriptStep[];
}
export const TranscriptStep: z.ZodType<TranscriptStep> = z.lazy(() =>
  z.object({
    seq: z.number().int().min(0),
    source: z.string(),
    kind: z.enum(['message', 'action', 'thinking', 'checks', 'helper', 'result', 'note', 'raw']),
    text: z.string(),
    status: z.enum(['running', 'ok', 'error']).optional(),
    added: z.number().int().optional(),
    deleted: z.number().int().optional(),
    output: z.string().optional(),
    outputTruncated: z.boolean().optional(),
    children: z.array(TranscriptStep).optional(),
  }),
);

export const TranscriptStepsResponse = z.object({
  steps: z.array(TranscriptStep),
  /** top-level steps in the whole transcript */
  total: z.number().int(),
});
export type TranscriptStepsResponse = z.infer<typeof TranscriptStepsResponse>;

/**
 * One row of the run page's Decisions card. A decision made (`by: 'arbiter' | 'user'`), or an
 * escalation still open (`by: 'open'`: `question` is its reason, `outcome` says who has it).
 */
export const DecisionView = z.object({
  id: z.string(), // dec_… (or esc_… for an open escalation)
  taskSeq: z.number().nullable(),
  question: z.string(),
  outcome: z.string(),
  by: z.enum(['arbiter', 'user', 'open']),
  /** Null for an open escalation. */
  decidedBy: z.enum(['arbiter', 'user']).nullable(),
  action: z.string().nullable(),
  summary: z.string(),
  reasoning: z.string(),
  createdAt: z.string(),
});
export type DecisionView = z.infer<typeof DecisionView>;

export const RunSummary = z.object({
  id: z.string(), // run_…
  title: z.string(),
  status: RunStatus,
  /** The coding agent the run works with. */
  provider: Provider,
  endReason: z.string().nullable(),
  endDetail: z.string().nullable(),
  repos: z.array(RunRepoView),
  tasksDone: z.number(),
  tasksTotal: z.number(),
  needsInput: z.boolean(),
  /** The oldest open question (`q_…`) of an active run, for the runs list's link. */
  firstOpenQuestionId: z.string().nullable(),
  /** Derived (data model §7): active, compute not counting, and a question (or the approval) is open. */
  paused: z.boolean(),
  compute: ComputeView,
  createdAt: z.string(),
  endedAt: z.string().nullable(),
  url: z.string(),
  /** The run's hours were given back (a refund is in the usage ledger). */
  refunded: z.boolean(),
  /** While `queued`: the run's place in the sandbox queue (1 = next); null otherwise. */
  queuePosition: z.number().int().nullable().optional(),
});
export type RunSummary = z.infer<typeof RunSummary>;

/**
 * The Claude sign-in of a subscription run, set while it's `signing_in`. `url` is null until
 * the sandbox reports it; `reason: 'recovery'` when the run's sandbox restarted.
 */
export const SignInView = z.object({
  url: z.string().nullable(),
  /** A Codex device sign-in's one-time code, entered on the link's page; null on a Claude run. */
  userCode: z.string().nullable(),
  expiresAt: z.string().nullable(),
  reason: z.enum(['start', 'recovery']),
});
export type SignInView = z.infer<typeof SignInView>;

/** One PR per run repo: `pending` until it's opened. */
export const PrView = z.object({
  repo: z.string(),
  number: z.number().nullable(),
  url: z.string().nullable(),
  state: z.enum(['draft', 'ready', 'pending']),
  /** Sliced runs: the slice this PR belongs to; absent or null otherwise. */
  sliceSeq: z.number().nullable().optional(),
  headBranch: z.string().nullable().optional(),
  publishState: z.string().nullable().optional(),
});
export type PrView = z.infer<typeof PrView>;

/** One repo's PR of a slice: url and state are null until it's opened. */
export const SlicePrView = z.object({
  repo: z.string(),
  number: z.number().nullable(),
  url: z.string().nullable(),
  state: z.enum(['draft', 'ready']).nullable(),
});
export type SlicePrView = z.infer<typeof SlicePrView>;

/** A slice's own sandbox for `get_run_status`: its job, its state and how often it was restarted. */
export const SliceSandboxView = z.object({
  job: z.enum(['slice', 'demo']),
  /** `creating`, `running`, `paused`, `lost` or `destroyed`. */
  state: z.string(),
  restarts: z.number().int(),
});
export type SliceSandboxView = z.infer<typeof SliceSandboxView>;

/** A slice of a sliced run, for the coding agent (`get_run_status`, stacked-slices PRD §7.8). */
export const SliceSummaryView = z.object({
  seq: z.number(),
  title: z.string(),
  summary: z.string(),
  parentSeq: z.number().nullable(),
  state: SliceState,
  /** One per repo the slice touches, in the run's repo order, with its own publish state. */
  prs: z.array(
    SlicePrView.extend({
      publishState: PublishState.nullable(),
      publishError: z.string().nullable(),
    }),
  ),
  /**
   * Where publishing the slice stands, over its repos: the least advanced one (`failed`, then
   * `waiting_for_github`, `retrying`, `pending`, `published`); null before it's published.
   */
  publishState: PublishState.nullable(),
  /** The slice's newest live sandbox (else its newest one); null when it has none. */
  sandbox: SliceSandboxView.nullable(),
});
export type SliceSummaryView = z.infer<typeof SliceSummaryView>;

/** A slice on the run page (stacked-slices PRD §7.8). */
export const SliceView = SliceSummaryView.omit({
  publishState: true,
  sandbox: true,
}).extend({
  /** Why the slice failed or was skipped (e.g. `Slice 1 didn't finish.`). */
  reason: z.string().optional(),
  /** The slice's `slice_state` reason when it failed (run-retry PRD §7.1), else null. */
  failureReason: z.string().nullable(),
  /**
   * One per repo the slice touches, in the run's repo order, with where publishing it stands
   * (run-retry PRD §7.8): `publishState` null before the slice is published or on older runs.
   */
  prs: z.array(
    SlicePrView.extend({
      publishState: PublishState.nullable(),
      publishError: z.string().nullable(),
    }),
  ),
  /** The slice's task numbers (`TaskView.seq`), in order. */
  tasks: z.array(z.number()),
  /** The slice's demo, null until one is recorded. */
  demo: DemoView.nullable(),
  /** The slice's sandbox is asked for and waits for a free slot (a pending sandbox request). */
  waitingForSandbox: z.boolean(),
  /** The latest graph of the slice's engine run per repo, for the repos that sent one. */
  engineGraphs: z.array(
    z.object({
      repo: z.string(),
      graph: EngineGraph,
      reviewers: z.array(RunReviewerView),
      reviewResults: z.array(ReviewerResult).nullable(),
    }),
  ),
});
export type SliceView = z.infer<typeof SliceView>;

/** Why a run was refunded: its end reason, or `ours` (R1). */
export const RefundReason = z.string();
export type RefundReason = z.infer<typeof RefundReason>;

/**
 * How an ended run ended (PRD §9): `detail` says what happened and what to do next. `notDone`
 * and `dropped` list task numbers; a dropped task has the expired question that dropped it.
 */
export const RunEndView = z.object({
  status: z.enum(['done', 'partial', 'cancelled', 'failed']),
  reason: z.string().nullable(),
  /** Whose failure ended the run (`runs.end_kind`): `ours`, `user`, `work` or `none`; null on older runs. */
  kind: z.enum(['ours', 'user', 'work', 'none']).nullable(),
  /** What caused the end (`runs.end_cause`, e.g. `opening_prs_deadline`), null when not recorded. */
  cause: z.string().nullable(),
  detail: z.string().nullable(),
  refunded: z.boolean(),
  notDone: z.array(z.number()),
  dropped: z.array(
    z.object({ seq: z.number(), questionId: z.string().nullable() }),
  ),
});
export type RunEndView = z.infer<typeof RunEndView>;

/** Publishing the run's work (run-retry PRD §7.10): held on a GitHub 401. */
export const PublishingView = z.object({
  blocked: z.boolean(),
  holdUntil: z.string().nullable(),
  /** Why publishing is held (`runs.github_hold_reason`), null when it isn't. */
  reason: z.enum(['github_revoked', 'repo_access_lost']).nullable(),
  /** The repo whose access was lost (`runs.github_hold_repo`, full name), null otherwise. */
  repo: z.string().nullable(),
  /** A slice's publish is `retrying`: GitHub is having trouble (5xx, 429, network), gx retries for up to 6 h. */
  retrying: z.boolean(),
});
export type PublishingView = z.infer<typeof PublishingView>;

/** One line of the run page's Activity feed: a plain sentence about what the run is doing. */
export const ActivityItem = z.object({ at: z.string(), message: z.string() });
export type ActivityItem = z.infer<typeof ActivityItem>;

/** How many Activity lines a run detail carries, the latest ones. */
export const ACTIVITY_LIMIT = 50;

export const RunDetail = RunSummary.extend({
  prdPath: z.string().nullable(),
  autonomy: AutonomySchema,
  taskApproval: z.boolean(),
  /** The values the run started with (the user's settings or the `start_run` override). */
  slicePrs: z.boolean(),
  prSize: PrSizeSchema,
  accessMode: AccessMode,
  branch: z.string(),
  signInUrl: z.string().nullable(),
  signInExpiresAt: z.string().nullable(),
  signIn: SignInView.nullable(),
  tasks: z.array(TaskView),
  decisions: z.array(DecisionView),
  openQuestionIds: z.array(z.string()),
  prs: z.array(PrView),
  /** Null while the run is active. */
  end: RunEndView.nullable(),
  /** The latest `ACTIVITY_LIMIT` Activity lines, oldest first. */
  activity: z.array(ActivityItem),
  /** The run's demo, null when it has none (partly done, or from before demos). */
  demo: DemoView.nullable(),
  /** The live tester's final verdicts on the test plan (PRD §7.4), null without one or before the run finished. */
  testPlan: TestPlanResult.nullable().optional(),
  /** The run's slices in `seq` order; null on an unsliced run. */
  slices: z.array(SliceView).nullable(),
  /** Publishing the run's work: GitHub hold and failures. */
  publishing: PublishingView,
  /** Until when the run can be resumed (ISO, `endedAt + 7 d`); null when it can't be now (R9). */
  resumableUntil: z.string().nullable(),
  /** Since when the run waits for the AI provider (ISO, `runs.waiting_for_ai_since`); null when it doesn't. */
  waitingForAiSince: z.string().nullable(),
  /** When the AI provider said the run's usage limit resets (ISO, `runs.ai_resets_at`); null when unknown. */
  aiResetsAt: z.string().nullable(),
  /** While `queued`: the run's place in the sandbox queue (1 = next); null otherwise. */
  queuePosition: z.number().int().nullable(),
});
export type RunDetail = z.infer<typeof RunDetail>;

/** One of the run's sandboxes, as `get_run_status` lists them (R4). */
export const SandboxSummaryView = z.object({
  job: z.enum(['main', 'slice', 'demo']),
  /** The slice (`seq`) a slice or demo sandbox works on. */
  sliceSeq: z.number().int().nullable(),
  /** `creating`, `running`, `paused`, `lost` or `destroyed`. */
  state: z.string(),
});
export type SandboxSummaryView = z.infer<typeof SandboxSummaryView>;

/** Tests that already failed on a repo before the run touched it (setup's baseline). */
export const BaselineFailuresView = z.object({
  repo: z.string(),
  tests: z.array(z.string()),
});
export type BaselineFailuresView = z.infer<typeof BaselineFailuresView>;

export const RunStatusForAgent = RunSummary.extend({
  phase: z.string(),
  /** `get_run_status` only: the status as the dashboard labels it (`RUN_STATUS_LABELS`, e.g. "Opening PRs"). */
  statusLabel: z.string().optional(),
  signInUrl: z.string().nullable(),
  signIn: SignInView.nullable(),
  /** `QuestionView[]` (contracts `questions.ts`). */
  openQuestions: z.array(z.unknown()),
  message: z.string(),
  /** The values the run started with (the user's settings or the `start_run` override). */
  slicePrs: z.boolean(),
  prSize: PrSizeSchema,
  /** `get_run_status` only: the tasks (with `blocked`) and the decisions, as on the run page. */
  tasks: z.array(TaskView).optional(),
  decisions: z.array(DecisionView).optional(),
  /** `get_run_status` only: the PR links, one per repo. */
  prs: z.array(PrView).optional(),
  /** `get_run_status` only: how the run ended, null while it's active. */
  end: RunEndView.nullable().optional(),
  /** `get_run_status` only: the run's slices with their PRs; null on an unsliced run. */
  slices: z.array(SliceSummaryView).nullable().optional(),
  /** `get_run_status` only: publishing (the GitHub hold). */
  publishing: PublishingView.optional(),
  /** `get_run_status` only: per repo with any, the tests that failed before the run (setup's baseline). */
  baselineFailures: z.array(BaselineFailuresView).optional(),
  /** `get_run_status` only: the run's sandboxes with their job, slice and state. */
  sandboxes: z.array(SandboxSummaryView).optional(),
  /** `get_run_status` only: since when the run waits for the AI provider (ISO); null when it doesn't. */
  waitingForAiSince: z.string().nullable().optional(),
  /** `get_run_status` only: when the AI provider said the run's usage limit resets (ISO); null when unknown. */
  aiResetsAt: z.string().nullable().optional(),
  /** Until when the run can be resumed with `resume_run` (ISO); null when it can't be now (R9). */
  resumableUntil: z.string().nullable(),
  /** While `queued`: the run's place in the sandbox queue (1 = next); null otherwise. */
  queuePosition: z.number().int().nullable(),
});
export type RunStatusForAgent = z.infer<typeof RunStatusForAgent>;

export const RunsFilter = z.enum(['all', 'active', 'needs', 'finished']);
export type RunsFilter = z.infer<typeof RunsFilter>;

export const ListRunsResponse = z.object({ runs: z.array(RunSummary) });
export type ListRunsResponse = z.infer<typeof ListRunsResponse>;

export const GetRunResponse = z.object({ run: RunDetail });
export type GetRunResponse = z.infer<typeof GetRunResponse>;

/** `POST /api/v1/runs/:runId/cancel`: the run after the cancel. */
export const CancelRunResponse = z.object({ run: RunDetail });
export type CancelRunResponse = z.infer<typeof CancelRunResponse>;
/** `POST /api/v1/runs/:runId/resume`: optional; refused like a start (`active_run_limit`, `no_hours`, `low_hours`). */
export const ResumeRunBody = z.object({
  /** Resume even with less than 1 hour of working time left (after a `low_hours` refusal). */
  acceptLowHours: z.boolean().optional(),
});
export type ResumeRunBody = z.infer<typeof ResumeRunBody>;
/** `POST /api/v1/runs/:runId/sign-in-code`: the code from the Claude sign-in page. Never stored or logged. */
export const SubmitSignInCodeBody = z.object({
  code: z.string().trim().min(1).max(512),
});
export type SubmitSignInCodeBody = z.infer<typeof SubmitSignInCodeBody>;
export const SubmitSignInCodeResponse = z.object({
  ok: z.literal(true),
  message: z.string(),
});
export type SubmitSignInCodeResponse = z.infer<typeof SubmitSignInCodeResponse>;

/** The dashboard's status badge label for each status; `get_run_status` returns it as `statusLabel`. */
export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  queued: 'Queued',
  starting: 'Starting',
  signing_in: 'Waiting for sign-in',
  setting_up: 'Setting up',
  planning: 'Planning',
  waiting_for_you: 'Waiting for you',
  running: 'Running',
  recovering: 'Recovering',
  opening_prs: 'Opening PRs',
  waiting_for_github: 'Waiting for GitHub',
  done: 'Done',
  partial: 'Partly done',
  cancelled: 'Cancelled',
  failed: 'Failed',
};

/** The longer label of each status; `get_run_status` returns it as `phase`. */
export const RUN_PHASE_LABELS: Record<RunStatus, string> = {
  queued: 'Waiting for a free sandbox',
  starting: 'Starting',
  signing_in: 'Waiting for sign-in',
  setting_up: 'Setting up',
  planning: 'Planning',
  waiting_for_you: 'Waiting for you',
  running: 'Running',
  recovering: 'Recovering',
  opening_prs: 'Opening pull requests',
  waiting_for_github: 'Waiting for GitHub',
  done: 'Done',
  partial: 'Partly done',
  cancelled: 'Cancelled',
  failed: 'Failed',
};

/* ---------------- MCP tool inputs ---------------- */

export const GetRunStatusInput = { runId: z.string().min(1) };
/** `submit_sign_in_code`: the code from the Claude sign-in page (a Codex run takes none). Never stored or logged. */
export const SubmitSignInCodeInput = {
  runId: z.string().regex(/^run_/, 'Give the run id, e.g. "run_…".'),
  code: z.string().trim().min(1).max(512),
};
export const CancelRunInput = { runId: z.string().min(1) };
export const ResumeRunInput = {
  runId: z.string().min(1),
  acceptLowHours: z.boolean().optional(),
};
export const ListRunsInput = {
  filter: RunsFilter.optional(),
  limit: z.number().int().min(1).max(50).optional(),
};
