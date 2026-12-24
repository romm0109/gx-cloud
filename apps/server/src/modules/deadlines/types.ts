import type { Db } from '@graph-execution-cloud/db';
import type { Deps } from '../../deps.js';

/**
 * One kind of deadline (architecture §6.1): deadlines fire from columns that already exist,
 * never from stored timers, so there is nothing to cancel when the thing they guard changes.
 */
export interface DeadlineChecker {
  name: string;
  /** Finds candidate ids with a cheap indexed query. */
  due(db: Db, now: Date): Promise<string[]>;
  /** Handles one id in its own transaction: lock, re-check, act. Must be safe to run twice. */
  handle(deps: Deps, id: string, now: Date): Promise<void>;
}

/** `2 h`, `30 min`: rounded to hours from an hour up, else to minutes. */
export function formatLeft(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min >= 60) return `${Math.round(min / 60)} h`;
  return `${min} min`;
}

/** `3 hours`, `1 hour`, `45 minutes`. */
export function formatWindow(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min >= 60 && min % 60 === 0)
    return `${min / 60} ${min === 60 ? 'hour' : 'hours'}`;
  return `${min} ${min === 1 ? 'minute' : 'minutes'}`;
}
