import { escalations, questions } from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import {
  goOnWithFinalPlan,
  openQuestion,
  reaskedByNewSandbox,
} from '../../modules/questions/service.js';
import { moveRun } from '../../modules/runs/state.js';
import type { EventHandler } from './index.js';

/**
 * The runner asked the user something: saves the question, its blocked tasks, and notifies the
 * user. Setup, clarify and approval questions come before any work and block no task (the
 * runner sends none). An approval question moves the run to `waiting_for_you`; an escalation
 * question moves its escalation to `asked_user`.
 */
export const questionOpened: EventHandler<'question_opened'> = async (
  ctx,
  event,
) => {
  const saved = await openQuestion(ctx.tx, ctx.deps, ctx.run, event);
  if (!saved) {
    // Asked again by a newer sandbox (a main sandbox started again from its pause checkpoint)
    // after it was answered: its answer goes to this one.
    if (await reaskedByNewSandbox(ctx.tx, ctx.run.id, event.questionId, ctx.sandbox.id)) {
      ctx.deps.logger.info(
        { runId: ctx.run.id, questionId: event.questionId, sandboxId: ctx.sandbox.id },
        'question asked again by a newer sandbox, its answer goes there',
      );
      if (
        event.kind === 'approval' &&
        (await goOnWithFinalPlan(ctx.tx, ctx.deps, ctx.run))
      )
        ctx.run = { ...ctx.run, status: 'running' };
    }
    return;
  }
  // The answer goes back to this sandbox (a run has several, R4).
  await ctx.tx
    .update(questions)
    .set({ sandboxId: ctx.sandbox.id })
    .where(eq(questions.id, event.questionId));
  if (event.kind === 'approval') {
    // A repeat (the run already waits) changes nothing.
    if (ctx.run.status !== 'waiting_for_you') {
      await moveRun(ctx.tx, ctx.run.id, 'waiting_for_you', {}, {
        logger: ctx.deps.logger,
      });
      ctx.run = { ...ctx.run, status: 'waiting_for_you' };
    }
  } else if (event.kind === 'escalation' && event.escalationId) {
    await ctx.tx
      .update(escalations)
      .set({ status: 'asked_user' })
      .where(
        and(
          eq(escalations.id, event.escalationId),
          eq(escalations.runId, ctx.run.id),
          eq(escalations.status, 'reviewing'),
        ),
      );
  }
};
