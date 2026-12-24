// Fixed lists of values. Each is stored as `text` with a `CHECK` constraint.

// One list: the db enum is the contracts list.
export {
  ACTIVE_RUN_STATUSES,
  ENDED_RUN_STATUSES,
  HOLDING_RUN_STATUSES,
  LIVE_RUN_STATUSES,
  RUN_STATUSES,
  type RunStatus,
  AGENT_ROLES,
  AGENT_CALL_SOURCES,
  MERGE_KINDS,
  MERGE_OUTCOMES,
} from '@graph-execution-cloud/contracts';

/** Outside providers an account can sign in with. */
export const IDENTITY_PROVIDERS = ['google'] as const;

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
export type TaskState = (typeof TASK_STATES)[number];

export const SLICE_STATES = [
  'pending',
  'running',
  'testing',
  'recovering',
  'passed',
  'failed',
  'skipped',
] as const;
export type SliceState = (typeof SLICE_STATES)[number];

/** Where a run goes once its main sandbox, started again only for the login relay, signed in (`runs.relay_restart_to`). */
export const RELAY_RESTART_TO = ['running', 'opening_prs'] as const;
export type RelayRestartTo = (typeof RELAY_RESTART_TO)[number];

/** Why a run's publishing is held (`runs.github_hold_reason`). */
export const GITHUB_HOLD_REASONS = ['github_revoked', 'repo_access_lost'] as const;
export type GithubHoldReason = (typeof GITHUB_HOLD_REASONS)[number];

export const AUTONOMY_LEVELS = ['ask', 'decide'] as const;
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

/** How big the planner makes the PRs while slicing is on (`users.pr_size`, `runs.pr_size`). */
export const PR_SIZES = ['bigger', 'smaller'] as const;
export type PrSize = (typeof PR_SIZES)[number];

/** Whether the owner let a new account in (`users.approval`); see `SIGNUP_APPROVAL_EMAIL`. */
export const APPROVAL_STATES = ['pending', 'approved', 'rejected'] as const;
export type ApprovalState = (typeof APPROVAL_STATES)[number];

export const ACCESS_MODES = ['api_key', 'subscription'] as const;
export type AccessMode = (typeof ACCESS_MODES)[number];

/** The coding agent a run works with (contracts `Provider`). */
export const PROVIDERS = ['claude', 'codex'] as const;
export type Provider = (typeof PROVIDERS)[number];

export const CREDENTIAL_PROVIDERS = ['anthropic', 'openai'] as const;
export type CredentialProvider = (typeof CREDENTIAL_PROVIDERS)[number];

export const CREDENTIAL_STATUSES = ['valid', 'invalid'] as const;
export type CredentialStatus = (typeof CREDENTIAL_STATUSES)[number];

export const CONNECTION_STATUSES = ['active', 'revoked'] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

export const REPO_STATUSES = ['active', 'no_access', 'not_found'] as const;
export type RepoStatus = (typeof REPO_STATUSES)[number];

export const SANDBOX_STATUSES = [
  'creating',
  'running',
  'paused',
  'lost',
  'destroyed',
] as const;
export type SandboxStatus = (typeof SANDBOX_STATUSES)[number];

export const RUNNER_COMMAND_TYPES = [
  'answers',
  'approval',
  'hard_stop',
  'cancel',
  'prepare_pause',
  'shutdown',
  'build_slice',
  'record_demo',
] as const;
export type RunnerCommandType = (typeof RUNNER_COMMAND_TYPES)[number];

export const SETUP_SOURCES = ['repo_file', 'saved', 'agent'] as const;
export type SetupSource = (typeof SETUP_SOURCES)[number];

export const PR_STATES = ['draft', 'ready'] as const;
export type PrState = (typeof PR_STATES)[number];

export const ESCALATION_CATEGORIES = ['plan', 'spec', 'code'] as const;
export type EscalationCategory = (typeof ESCALATION_CATEGORIES)[number];

export const ESCALATION_STATUSES = [
  'reviewing',
  'asked_user',
  'resolved',
  'dropped',
] as const;
export type EscalationStatus = (typeof ESCALATION_STATUSES)[number];

export const QUESTION_KINDS = [
  'clarify',
  'escalation',
  'approval',
  'follow_up',
] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];

/** Where publishing a slice repo stands (`slice_repos.publish_state`). */
export const PUBLISH_STATES = [
  'pending',
  'published',
  'retrying',
  'waiting_for_github',
  'failed',
] as const;
export type PublishState = (typeof PUBLISH_STATES)[number];

/** Whether a failed task's retry may help (`tasks.retry_verdict`). */
export const RETRY_VERDICTS = [
  'likely_to_work',
  'unlikely_to_help',
  'unclear',
] as const;
export type RetryVerdict = (typeof RETRY_VERDICTS)[number];

export const QUESTION_STATUSES = [
  'open',
  'answered',
  'expired',
  'withdrawn',
] as const;
export type QuestionStatus = (typeof QUESTION_STATUSES)[number];

export const ANSWER_SOURCES = ['web', 'agent'] as const;
export type AnswerSource = (typeof ANSWER_SOURCES)[number];

export const DECIDERS = ['arbiter', 'user'] as const;
export type Decider = (typeof DECIDERS)[number];

export const DECISION_ACTIONS = [
  'continue_as_planned',
  'adjust_plan',
  'drop_tasks',
  'waive_cases',
  'assumption',
  'other',
] as const;
export type DecisionAction = (typeof DECISION_ACTIONS)[number];

export const LEDGER_ENTRIES = ['charge', 'refund'] as const;
export type LedgerEntry = (typeof LEDGER_ENTRIES)[number];

/** Why an hour grant was made (`hour_grants.kind`). */
export const HOUR_GRANT_KINDS = ['trial', 'admin'] as const;
export type HourGrantKind = (typeof HOUR_GRANT_KINDS)[number];

export const NOTIFICATION_KINDS = [
  'input_needed',
  'reminder',
  'sign_in_needed',
  'compute_80',
  'pr_ready',
  'demo_skipped',
  'run_partial',
  'run_failed',
  'github_needed',
  'daily_limit',
  'low_balance',
  'no_balance',
  'hours_added',
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const NOTIFICATION_CHANNELS = [
  'email',
  'dashboard',
  'push',
  'slack',
] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export const DELIVERY_CHANNELS = [
  'email',
  'push',
  'slack',
] as const satisfies readonly NotificationChannel[];
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number];

export const DELIVERY_STATUSES = ['pending', 'sent', 'failed'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/** Who owned the failure that ended a run (`runs.end_kind`). */
export const END_KINDS = ['ours', 'user', 'work', 'none'] as const;
export type EndKind = (typeof END_KINDS)[number];

/** What a sandbox does (`sandboxes.job`). */
export const SANDBOX_JOBS = ['main', 'slice', 'demo'] as const;
export type SandboxJob = (typeof SANDBOX_JOBS)[number];

/** Who destroyed a sandbox and why (`sandboxes.destroy_reason`). */
export const DESTROY_REASONS = [
  'run_ended',
  'slice_finished',
  'job_finished',
  'demo_over',
  'replaced',
  'relay_restart',
  'orphan_sweep',
  'run_deleted',
  'account_deleted',
  /** The watchdog destroyed a sandbox older than its 48 h lifetime (PRD R3). */
  'lifetime',
  /**
   * A slice or demo sandbox on a provider that can't pause (`pause: 'none'`, R4), destroyed after
   * its pause checkpoint; the next generation restores it once its run's login relay is back.
   */
  'cold_pause',
] as const;
export type DestroyReason = (typeof DESTROY_REASONS)[number];
