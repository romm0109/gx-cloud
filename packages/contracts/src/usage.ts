import { z } from 'zod';
import { RefundReason, RunStatus } from './runs.js';

/** The Usage page (`GET /api/v1/usage`, PRD 7.14): the hour balance, the plan's limits and the per-day ledger. */

/** One run's working time on one UTC day (a `usage_days` row). */
export const UsageEntry = z.object({
  /** The UTC day, `YYYY-MM-DD`. */
  day: z.string(),
  /** Null once the run was deleted: its hours still count. */
  runId: z.string().nullable(), // run_…
  runTitle: z.string().nullable(),
  ms: z.number(),
  /** A refunded row doesn't count against the day's hours. */
  refunded: z.boolean(),
  /** The refund's reason: one of `REFUND_REASONS`, or `ours`. */
  reason: RefundReason.nullable(),
});
export type UsageEntry = z.infer<typeof UsageEntry>;

export const PlanName = z.enum(['free', 'internal']);
export type PlanName = z.infer<typeof PlanName>;

/** A plan's limits as the dashboard shows them. */
export const PlanLimitsView = z.object({
  activeRuns: z.number(),
  reposPerRun: z.number(),
  agentsAtOnce: z.number(),
  answerWindowMinutes: z.number(),
});
export type PlanLimitsView = z.infer<typeof PlanLimitsView>;

/** `GET /api/v1/usage/entries?cursor=&limit=`: a page of the last 30 days' ledger, newest first. */
export const UsageEntriesQuery = z.object({
  /** Opaque; the `nextCursor` of the page before. */
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type UsageEntriesQuery = z.infer<typeof UsageEntriesQuery>;

export const UsageEntriesResponse = z.object({
  entries: z.array(UsageEntry),
  /** Pass as `cursor` for the next page; `null` when the 30-day history ends. */
  nextCursor: z.string().nullable(),
});
export type UsageEntriesResponse = z.infer<typeof UsageEntriesResponse>;

/** `GET /api/v1/usage/balance`: the hour balance and the user's active runs. */
export const HoursBalanceView = z.object({
  /** The hours granted in total. */
  grantedMs: z.number(),
  /** The hours used since the first grant. */
  usedMs: z.number(),
  leftMs: z.number(),
  trial: z.enum(['none', 'active', 'used_elsewhere']),
  /** Every grant is a trial grant, so the meter says "of your free trial". */
  onTrial: z.boolean(),
  /** Newest first. */
  activeRuns: z.array(
    z.object({
      id: z.string(), // run_…
      title: z.string(),
      status: RunStatus,
      needsInput: z.boolean(),
      paused: z.boolean(),
      counting: z.boolean(),
      /** The run's non-refunded working time since `balance_since`, with the stretch counting now. */
      usedMs: z.number(),
    }),
  ),
});
export type HoursBalanceView = z.infer<typeof HoursBalanceView>;

/** One row of `hour_grants`, for the Usage page. */
export const HourGrantView = z.object({
  id: z.string(),
  kind: z.enum(['trial', 'admin']),
  /** Negative when gx removed hours. */
  hours: z.number(),
  reason: z.string().nullable(),
  createdAt: z.string(),
});
export type HourGrantView = z.infer<typeof HourGrantView>;

export const UsageView = z.object({
  hours: HoursBalanceView,
  limits: PlanLimitsView,
  /** The hour grants, newest first. */
  grants: z.array(HourGrantView),
  /** The latest 5 of the last 30 days, newest first. The rest: `GET /api/v1/usage/entries`. */
  entries: z.array(UsageEntry),
  /** More entries than `entries` in the last 30 days. */
  hasMoreEntries: z.boolean(),
  contactEmail: z.string(),
});
export type UsageView = z.infer<typeof UsageView>;
