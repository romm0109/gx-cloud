import {
  questions,
  runs,
  withTx,
  ACTIVE_RUN_STATUSES,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { eq, sql } from 'drizzle-orm';
import { notify } from '../notifications/service.js';
import { formatLeft, type DeadlineChecker } from './types.js';

/**
 * Answer reminders (PRD 7.9): one after a third of the answer window, one 30 minutes before
 * it ends (only when the window is longer than 30 minutes). No column records them: the
 * `reminder:<questionId>:<n>` dedupe key in `notifications` is the record of what was sent.
 */

export const SECOND_REMINDER_BEFORE_MS = 30 * 60_000;

const ACTIVE = new Set<string>(ACTIVE_RUN_STATUSES);

/** When each reminder is due. `second` is null when the window is 30 minutes or less. */
export function reminderTimes(q: { createdAt: Date; expiresAt: Date }): {
  first: Date;
  second: Date | null;
} {
  const windowMs = q.expiresAt.getTime() - q.createdAt.getTime();
  return {
    first: new Date(q.createdAt.getTime() + windowMs / 3),
    second:
      windowMs > SECOND_REMINDER_BEFORE_MS
        ? new Date(q.expiresAt.getTime() - SECOND_REMINDER_BEFORE_MS)
        : null,
  };
}

export const reminders: DeadlineChecker = {
  name: 'reminders',

  async due(db, now) {
    const at = now.toISOString();
    const second = sql`(q.expires_at - q.created_at) > interval '30 minutes' and ${at}::timestamptz >= q.expires_at - interval '30 minutes'`;
    const first = sql`${at}::timestamptz >= q.created_at + (q.expires_at - q.created_at) / 3`;
    const { rows } = await db.execute<{ id: string }>(sql`
      select q.id from questions q
      where q.status = 'open' and q.expires_at > ${at}::timestamptz
        and (
          (${second} and not exists (
            select 1 from notifications n where n.question_id = q.id and n.dedupe_key = 'reminder:' || q.id || ':2'))
          or (${first} and not (${second}) and not exists (
            select 1 from notifications n where n.question_id = q.id and n.dedupe_key = 'reminder:' || q.id || ':1'))
        )
      order by q.expires_at`);
    return rows.map((r) => r.id);
  },

  async handle(deps, id, now) {
    await withTx(deps.db, async (tx) => {
      // Lock order: run → sandbox → questions (the notification below needs the run too).
      const [peek] = await tx
        .select({ runId: questions.runId })
        .from(questions)
        .where(eq(questions.id, id));
      if (!peek) return;
      const [run] = await tx
        .select()
        .from(runs)
        .where(eq(runs.id, peek.runId))
        .for('update');
      const [q] = await tx
        .select()
        .from(questions)
        .where(eq(questions.id, id))
        .for('update');
      if (!q || q.status !== 'open' || q.expiresAt.getTime() <= now.getTime())
        return;
      if (!run || !ACTIVE.has(run.status)) return;

      const { first, second } = reminderTimes(q);
      // Once the second is due, the first is skipped: one reminder is enough.
      const n =
        second && now.getTime() >= second.getTime()
          ? 2
          : now.getTime() >= first.getTime()
            ? 1
            : null;
      if (!n) return;

      const sent = await notify(tx, deps, {
        userId: run.userId,
        kind: 'reminder',
        runId: run.id,
        questionId: q.id,
        dedupeKey: `reminder:${q.id}:${n}`,
        text: `${run.title}: ${formatLeft(q.expiresAt.getTime() - now.getTime())} left to answer '${q.prompt}'.`,
        href: `/runs/${toApiId('run', run.id)}/questions/${toApiId('q', q.id)}`,
      });
      if (sent)
        deps.logger.info(
          { runId: run.id, questionId: q.id, reminder: n },
          'reminder sent',
        );
    });
  },
};
