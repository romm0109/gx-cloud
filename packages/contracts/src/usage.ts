import { z } from 'zod';
import { RunStatus } from './runs.js';

/** The Usage page (`GET /api/v1/usage`, PRD 7.14): the active runs and the working time by day. */

/** One run's working time on one UTC day (a `usage_days` row). */
export const UsageEntry = z.object({
  /** The UTC day, `YYYY-MM-DD`. */
  day: z.string(),
  /** Null once the run was deleted: its hours still count. */
  runId: z.string().nullable(), // run_…
  runTitle: z.string().nullable(),
  ms: z.number(),
});
export type UsageEntry = z.infer<typeof UsageEntry>;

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

/** An active run and its working time so far. */
export const ActiveRunUsage = z.object({
  id: z.string(), // run_…
  title: z.string(),
  status: RunStatus,
  needsInput: z.boolean(),
  paused: z.boolean(),
  /** With the stretch counting now. */
  usedMs: z.number(),
});
export type ActiveRunUsage = z.infer<typeof ActiveRunUsage>;

export const UsageView = z.object({
  /** Newest first. */
  activeRuns: z.array(ActiveRunUsage),
  /** The latest 5 of the last 30 days, newest first. The rest: `GET /api/v1/usage/entries`. */
  entries: z.array(UsageEntry),
  /** More entries than `entries` in the last 30 days. */
  hasMoreEntries: z.boolean(),
});
export type UsageView = z.infer<typeof UsageView>;
