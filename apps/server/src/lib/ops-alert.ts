import type { Deps } from '../deps.js';

/** The `check` of an `ops_alert` line (R10). */
export const OPS_ALERT_CHECKS = [
  'hello_timeout',
  'silent',
  'exited',
  'step_deadline',
  'no_progress',
  'opening_prs_deadline',
  'relay_down',
  'no_worker',
  'slice_no_worker',
  'invalid_transition',
  'bad_event',
  'checkpoint_failed',
  'agent_invalid',
  'error_event',
  'run_failed',
  'lifetime',
  /** A sandbox request has waited more than 15 minutes for a free slot of the cap (R5). */
  'sandbox_queue_long',
] as const;
export type OpsAlertCheck = (typeof OPS_ALERT_CHECKS)[number];

export interface OpsAlert {
  runId: string;
  sandboxId?: string | null;
  job?: string | null;
  step?: string | null;
  check: OpsAlertCheck;
  kind: 'ours' | 'user' | 'work';
  cause: string;
}

const SECRET =
  /(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{8,}|(?:api[_-]?key|token|secret|password)["':=\s]+[^\s"',;]{6,})/gi;

/** Plain text with anything that looks like a secret removed. */
export function redactCause(text: string): string {
  return text.replace(SECRET, '[redacted]').slice(0, 2000);
}

/** One structured log line at level `error`, for Loki to read later. No email. */
export function opsAlert(
  logger: Pick<Deps['logger'], 'error'>,
  alert: OpsAlert,
): void {
  logger.error(
    {
      event: 'ops_alert',
      runId: alert.runId,
      sandboxId: alert.sandboxId ?? null,
      job: alert.job ?? null,
      step: alert.step ?? null,
      check: alert.check,
      kind: alert.kind,
      cause: redactCause(alert.cause),
    },
    'ops_alert',
  );
}
