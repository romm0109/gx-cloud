// Domain types for the dashboard. Vocabulary follows docs/design/claude-design-brief.md §4.
import type {
  DemoView,
  EngineGraph,
  Provider,
  PublishingView,
  ReviewerResult,
  RunReviewerView,
  SliceView,
  TestPlanResult,
  TranscriptStep,
} from '@graph-execution-cloud/contracts';

// The data model's run statuses. "Paused" isn't stored: it's `Run.paused` (compute stopped while waiting).
export type RunStatus =
  // Waiting for a free sandbox slot (PRD R5): no clock runs and nothing is charged.
  | 'queued'
  | 'starting'
  | 'signing_in'
  | 'setting_up'
  | 'planning'
  | 'waiting_for_you'
  | 'running'
  | 'recovering'
  | 'opening_prs'
  // The work is done but publishing waits for GitHub to be reconnected (run-retry PRD §7.10).
  | 'waiting_for_github'
  | 'done'
  | 'partial'
  | 'cancelled'
  | 'failed';

export type TaskState =
  | 'not_started'
  | 'running'
  | 'validating'
  | 'merging'
  | 'merged'
  | 'escalated'
  | 'dropped'
  | 'not_done';

export type Autonomy = 'ask' | 'decide';

export interface RepoRef {
  name: string; // e.g. acme/api
  base: string; // base branch
  /** A real run's repo index (`RunRepoView.position`): engine nodes are prefixed `r<position>:`. */
  position?: number;
  /** The repo's latest engine graph (`RunRepoView.engineGraph`); absent or null before one is sent. */
  engineGraph?: EngineGraph | null;
  /** Why the repo isn't done although its tasks are (`RunRepoView.notDoneReason`): a failing `must` test case. */
  notDoneReason?: string | null;
  /** Tests that already failed before the run (`RunRepoView.baselineFailures`), with the secret that would enable each. */
  baselineFailures?: { name: string; secrets: string[] }[];
  /** The reviewers the run has on the repo (`RunRepoView.reviewers`); filled by the run detail, empty elsewhere. */
  reviewers?: RunReviewerView[];
  /** The reviewers' last results (`RunRepoView.reviewResults`); null when none or not loaded. */
  reviewResults?: ReviewerResult[] | null;
  /** The repo's settings page (`RunRepoView.repoSettingsPath`). */
  repoSettingsPath?: string;
}

export interface FileDiff {
  path: string;
  added: number;
  deleted: number;
}

export interface Task {
  id: number;
  title: string;
  state: TaskState;
  deps: number[];
  provider: string; // 'claude'
  elapsed?: string; // '12:08'
  /** A real task's start and end (ms since the epoch), for the graph's live timer. */
  startedAtMs?: number;
  finishedAtMs?: number;
  activity: string;
  /** The task's current step (`Running the checks round 1`), when the engine reports one. */
  step?: string;
  summary: string;
  diff?: { added: number; deleted: number; files: FileDiff[] };
  transcript?: TranscriptStep[];
  transcriptEmpty?: string;
  /**
   * Derived, not a stored state (data model §7): the task can't start until an escalation
   * is decided. Shown as "Waiting" while it's not started (`taskLook`).
   */
  blocked?: boolean;
  /** For blocked tasks: the escalated task id it waits on. */
  waitingOn?: number;
  /** The API's task id (`task_…`); absent in sample data. */
  apiId?: string;
  /** The engine's id of the task, as in its repo's `engineGraph`; absent in sample data. */
  engineTaskId?: string;
  /** The task's repo (`owner/name`); absent in sample data. */
  repo?: string;
  /** Why the task failed, from the engine's failure summary (run-retry PRD §7.3). */
  failureCause?: string;
}

export interface Decision {
  taskId: number;
  question: string;
  outcome: string;
  by: 'Arbiter' | 'You' | 'open';
}

export interface PullRequest {
  repo: string;
  number?: number;
  status: 'ready' | 'draft' | 'pending';
  url?: string;
  /** On a sliced run: the slice the PR belongs to (one PR per slice per repo). */
  slice?: number;
}

export interface QuestionOption {
  id: string;
  label: string;
  detail: string;
  recommended?: boolean;
}

export interface Evidence {
  path: string;
  lines: string; // '12–31'
  snippet: { n: number; code: string; hl?: boolean }[];
}

export type QuestionStatus = 'open' | 'answered' | 'expired' | 'withdrawn';

export interface Question {
  id: string;
  runId: string;
  taskId: number;
  kind: 'escalation' | 'clarify' | 'approval' | 'follow_up';
  status: QuestionStatus;
  prompt: string;
  reason: string;
  /** Code excerpts the question points at. */
  evidence?: Evidence[];
  /** Quotes from the spec the question points at. */
  quotes?: string[];
  /** What the agent reported with its escalation (findings, the fixer's summary): its words, not the spec. */
  notes?: string[];
  /** Why the recommended option is recommended. */
  recommendationReason?: string;
  options: QuestionOption[];
  expiresIn: string; // '2 h 41 min'
  expiresInMin: number;
  expiredAt?: string;
  /** When the answer window ends (ISO), for real questions: the countdown runs from it. */
  expiresAt?: string;
  blocks: number[];
  answer?: { optionId?: string; text?: string; by: string; at: string };
  /** The API id (`q_…`) of a real question; sample questions have none. */
  apiId?: string;
}

export interface ComputeUsage {
  usedMin: number;
  counting: boolean;
}

export interface Run {
  id: string; // run_7f3c2a91
  title: string;
  status: RunStatus;
  repos: RepoRef[];
  branch: string;
  autonomy: Autonomy;
  subscription: boolean; // subscription mode adds the sign-in phase
  /** The coding agent the run works with; Claude when absent (sample runs). */
  provider?: Provider;
  startedAt: string;
  compute: ComputeUsage;
  tasks: Task[];
  decisions: Decision[];
  prs: PullRequest[];
  questionIds: string[];
  /** Compute stopped while the run waits for the user (derived, data model §7). */
  paused?: boolean;
  refunded?: boolean;
  failureReason?: string;
  partial?: { reason: 'expired' | 'compute' | 'cancelled'; detail: string };
  /** A real run's end (`RunDetail.end`): what happened and what to do next. */
  end?: {
    reason: string | null;
    detail: string | null;
    refunded: boolean;
    notDone: number[];
    dropped: { seq: number; questionId: string | null }[];
  };
  /** Why the run ended and when (ISO), from the runs list; `out_of_hours` runs show "can resume". */
  endReason?: string | null;
  endedAt?: string | null;
  /** A cancelled run can be resumed until this time (ISO, 7 days after the cancel). */
  resumableUntil?: string;
  /** Sample runs only: the countdown's start, e.g. '24:18'. */
  signInExpiresIn?: string;
  /** A real run's sign-in while it's `signing_in`; `userCode` is a Codex device sign-in's code. */
  signIn?: {
    url: string | null;
    userCode?: string | null;
    expiresAt: string | null;
    recovery: boolean;
  };
  recoveringNote?: string;
  /** A real run's Activity feed (`RunDetail.activity`), oldest first. */
  activity?: { at: string; message: string }[];
  /** A real run's demo (`RunDetail.demo`): null or missing when it has none. */
  demo?: DemoView | null;
  /** The live tester's final verdicts on the test plan (`RunDetail.testPlan`, PRD §7.4); null or missing without one. */
  testPlan?: TestPlanResult | null;
  /** A sliced real run's slices (`RunDetail.slices`, stacked-slices PRD §7.8); null or missing when unsliced. */
  slices?: SliceView[] | null;
  /** Whether the run started with stacked PRs on (`RunDetail.slicePrs`); missing on summaries and sample runs. */
  slicePrs?: boolean;
  /** The PR size the run started with (`RunDetail.prSize`); missing on summaries and sample runs. */
  prSize?: 'bigger' | 'smaller';
  /** Where publishing stands (`RunDetail.publishing`, run-retry PRD §7.10); missing on summaries. */
  publishing?: PublishingView;
  /** Since when the run waits for the AI provider (`RunDetail.waitingForAiSince`, ISO); null or missing when it doesn't. */
  waitingForAiSince?: string | null;
  /** While `queued`: the run's place in the sandbox queue (`RunDetail.queuePosition`, 1 = next); null or missing otherwise. */
  queuePosition?: number | null;
  /** When the AI provider said the run's usage limit resets (`RunDetail.aiResetsAt`, ISO); null or missing when unknown. */
  aiResetsAt?: string | null;
}

export type NotificationKind =
  | 'input_needed'
  | 'reminder'
  | 'sign_in_needed'
  | 'compute_80'
  | 'pr_ready'
  | 'demo_skipped'
  | 'github_needed'
  | 'run_partial'
  | 'run_failed'
  | 'daily_limit'
  | 'low_balance'
  | 'no_balance'
  | 'hours_added';

export interface AppNotification {
  id: string;
  kind: NotificationKind;
  text: string;
  time: string;
  group: 'today' | 'earlier';
  unread: boolean;
  href: string;
  /** False when the user turned the in-app channel off for this kind: listed, but not counted as unread. */
  inDashboard?: boolean;
}
