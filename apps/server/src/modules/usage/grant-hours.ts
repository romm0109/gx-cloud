import { runs, users, withTx } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, desc, eq } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { notify } from '../notifications/service.js';
import { resumableUntil, resumeSlices } from '../runs/resumable.js';
import { addGrant, balanceOf } from './balance.js';

export interface GrantHoursInput {
  email: string;
  /** May be negative: it takes hours back. */
  hours: number;
  reason?: string | null;
}

export interface ResumableRun {
  id: string;
  apiId: string;
  title: string;
  resumableUntil: string;
}

export interface GrantHoursResult {
  grantId: string;
  leftMs: number;
  resumable: ResumableRun[];
  notified: boolean;
  /** The lines the script prints. */
  text: string;
}

/** Thrown for an email with no user: the script prints the message and exits with 1. */
export class UnknownUserError extends Error {
  constructor(email: string) {
    super(`No user with the email ${email}.`);
  }
}

const num = (n: number) => String(Math.round(n * 100) / 100);

/**
 * Adds `hours` (admin grant) to the user's balance in one transaction (the user row locked), then
 * reads the balance and the user's `out_of_hours` runs that can still be resumed. When the balance
 * ends above 0 after hours were added and such a run exists, sends `hours_added` for the newest.
 */
export async function grantHours(
  deps: Pick<Deps, 'db' | 'clock' | 'jobs' | 'config'>,
  input: GrantHoursInput,
): Promise<GrantHoursResult> {
  const now = deps.clock.now();
  const ms = Math.round(input.hours * 3_600_000);
  return withTx(deps.db, async (tx) => {
    const [user] = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.email, input.email.trim().toLowerCase()))
      .limit(1)
      .for('update');
    if (!user) throw new UnknownUserError(input.email);

    const grantId = await addGrant(
      tx,
      user.id,
      { kind: 'admin', ms, reason: input.reason ?? null },
      now,
    );
    const balance = await balanceOf(tx, user.id, now);

    const candidates = await tx
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.userId, user.id),
          eq(runs.status, 'cancelled'),
          eq(runs.endReason, 'out_of_hours'),
        ),
      )
      .orderBy(desc(runs.endedAt), desc(runs.id));
    const resumable: ResumableRun[] = [];
    for (const run of candidates) {
      const until = resumableUntil(run, await resumeSlices(tx, run.id), now);
      if (until)
        resumable.push({
          id: run.id,
          apiId: toApiId('run', run.id),
          title: run.title,
          resumableUntil: until,
        });
    }

    let notified = false;
    const newest = resumable[0];
    if (ms > 0 && balance.leftMs > 0 && newest) {
      await notify(tx, deps, {
        userId: user.id,
        kind: 'hours_added',
        dedupeKey: `hours_added:${grantId}`,
        text: `${num(input.hours)} h added. You can resume ${newest.title} now.`,
        href: `/runs/${newest.apiId}`,
        runId: newest.id,
      });
      notified = true;
    }

    const lines = [
      `${ms < 0 ? 'Removed' : 'Added'} ${num(Math.abs(input.hours))} h ${ms < 0 ? 'from' : 'to'} ${user.email}. Balance: ${num(balance.leftMs / 3_600_000)} h left.`,
      ...resumable.map(
        (r) => `${r.apiId} ${r.title} · resumable until ${r.resumableUntil}`,
      ),
    ];
    return { grantId, leftMs: balance.leftMs, resumable, notified, text: lines.join('\n') };
  });
}
