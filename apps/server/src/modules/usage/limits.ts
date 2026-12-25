/** How a run works, stored on each run as `runs.limits`. The same for every account. */
export interface RunLimits {
  /** How many agents work at once in one sandbox: sized to the sandbox, not to the account. */
  agentsAtOnce: number;
  /** How long a question waits for an answer before the run goes on without it. */
  answerWindowMs: number;
}

const HOUR = 3600_000;

export const RUN_LIMITS: RunLimits = {
  agentsAtOnce: 3,
  answerWindowMs: 24 * HOUR,
};

/** The UTC day of `now`, `YYYY-MM-DD`. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** 00:00 UTC of `now`'s day. */
export function startOfUtcDay(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}
