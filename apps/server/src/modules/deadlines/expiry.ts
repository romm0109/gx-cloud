import {
  ACTIVE_RUN_STATUSES,
  questions,
  runs,
  withTx,
  type Tx,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { uuidv7 } from 'uuidv7';
import { and, asc, eq, lte } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { recordDecision } from '../decisions/service.js';
import { appendRunEvent } from '../events/service.js';
import { resumeAfterAnswer } from '../questions/service.js';
import { sendCommand } from '../runs/commands.js';
import { endRun } from '../runs/service.js';
import type { DeadlineChecker } from './types.js';

/**
 * Question expiry (R5). A question that expires gets its recommended option as the answer and
 * the run goes on. An approval that expires ends the run `cancelled` / `approval_expired`, refunded.
 */

type QuestionRow = typeof questions.$inferSelect;
type RunRow = typeof runs.$inferSelect;

const ACTIVE = new Set<string>(ACTIVE_RUN_STATUSES);

/**
 * An unanswered question (not an approval) after its window: the recommended option is applied
 * as the answer, the run goes on and nothing is dropped (R5). The question stays `expired` for
 * history; the answer command carries the recommended option.
 */
async function applyRecommended(
  tx: Tx,
  deps: Deps,
  run: RunRow,
  q: QuestionRow,
  now: Date,
) {
  const options = q.options as {
    id: string;
    label?: string;
    recommended?: boolean;
  }[];
  const pick = options.find((o) => o.recommended) ?? options[0]!;
  // An escalation's expiry is a decision of the arbiter's, so the PR's Decisions lists it.
  if (q.escalationId) {
    const label = pick.label ?? pick.id;
    await recordDecision(tx, run.id, {
      id: uuidv7(),
      escalationId: q.escalationId,
      questionId: q.id,
      decidedBy: 'arbiter',
      action:
        pick.id === 'continue_as_planned' || /^continue/i.test(label)
          ? 'continue_as_planned'
          : 'other',
      summary: `Applied the recommended option “${label}”.`,
      reasoning: 'No answer in 24 hours.',
      guidance: null,
      planChanges: [],
    });
  }
  await sendCommand(
    tx,
    run.id,
    'answers',
    {
      answers: [
        { questionId: q.id, optionId: pick.id, text: null, expired: false, byExpiry: true },
      ],
    },
    // Back to the sandbox that asked (a run has several, R4).
    q.sandboxId ?? undefined,
  );
  await resumeAfterAnswer(tx, deps, run.id, now);
  deps.logger.info(
    { runId: run.id, questionId: q.id, optionId: pick.id },
    'question expired, recommended option applied',
  );
}

export const expiry: DeadlineChecker = {
  name: 'expiry',

  async due(db, now) {
    const rows = await db
      .select({ id: questions.id })
      .from(questions)
      .where(and(eq(questions.status, 'open'), lte(questions.expiresAt, now)))
      .orderBy(asc(questions.expiresAt));
    return rows.map((r) => r.id);
  },

  async handle(deps, id, now) {
    await withTx(deps.db, async (tx) => {
      // Lock order: run → sandbox → questions, as an answer. Whoever locks the run first wins.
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
      if (!q || q.status !== 'open' || q.expiresAt.getTime() > now.getTime())
        return;
      if (!run || !ACTIVE.has(run.status)) return;

      await tx
        .update(questions)
        .set({ status: 'expired' })
        .where(eq(questions.id, q.id));
      await appendRunEvent(tx, {
        runId: run.id,
        type: 'question.expired',
        data: { questionId: toApiId('q', q.id), kind: q.kind },
      });

      if (q.kind !== 'approval') {
        await applyRecommended(tx, deps, run, q, now);
        return;
      }

      await endRun(tx, deps, run.id, {
        status: 'cancelled',
        endReason: 'approval_expired',
      });
      deps.logger.info(
        { runId: run.id, questionId: q.id, kind: q.kind },
        'question expired, run cancelled',
      );
    });
  },
};
