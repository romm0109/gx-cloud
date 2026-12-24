import type { PlanLimitsView } from '@graph-execution-cloud/contracts';

/** Plan limits (PRD 7.16). Stored on each run as `runs.limits`. */
export interface PlanLimits {
  activeRuns: number;
  reposPerRun: number;
  agentsAtOnce: number;
  answerWindowMs: number;
  historyDays: number;
}

const HOUR = 3600_000;

const FREE: PlanLimits = {
  activeRuns: 3,
  reposPerRun: 7,
  agentsAtOnce: 3,
  answerWindowMs: 3 * HOUR,
  historyDays: 30,
};

/** Under this many working hours left, a start asks for `acceptLowHours`. */
export const LOW_BALANCE_MS = 3600_000;

/** Plans (PRD 7.1). `internal` is set by the operator (`update users set plan = 'internal' where email = …`), never by the API. */
export const PLANS = ['free', 'internal'] as const;
export type Plan = (typeof PLANS)[number];

/**
 * `internal`: staff and testing accounts, with more runs and agents at once and no hour
 * balance checks. Never offered.
 */
export const PLAN_LIMITS: Record<Plan, PlanLimits> = {
  free: FREE,
  internal: {
    ...FREE,
    activeRuns: 5,
    agentsAtOnce: 5,
    answerWindowMs: 24 * HOUR,
  },
};

export const PLAN_LABELS: Record<Plan, string> = {
  free: 'Free',
  internal: 'Internal',
};

/** `plan` if it's a known plan, else `free` (the retired `pro` and `max` too). */
export function planOf(plan: string): Plan {
  return (PLANS as readonly string[]).includes(plan) ? (plan as Plan) : 'free';
}

/** The plan's label ('Free', 'Pro', …); an unknown plan is Free. */
export function planLabel(plan: string): string {
  return PLAN_LABELS[planOf(plan)];
}

/** The limits of a plan; an unknown plan gets the Free limits. */
export function limitsFor(plan: string): PlanLimits {
  return PLAN_LIMITS[planOf(plan)];
}

const minutes = (ms: number) => Math.round(ms / 60_000);

/** A plan's limits as the dashboard shows them (minutes, not ms). */
export function limitsView(l: PlanLimits): PlanLimitsView {
  return {
    activeRuns: l.activeRuns,
    reposPerRun: l.reposPerRun,
    agentsAtOnce: l.agentsAtOnce,
    answerWindowMinutes: minutes(l.answerWindowMs),
  };
}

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
