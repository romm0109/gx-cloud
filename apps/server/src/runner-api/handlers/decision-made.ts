import { escalations, questions, tasks } from '@graph-execution-cloud/db';
import { redact } from '@graph-execution-cloud/shared';
import { and, eq } from 'drizzle-orm';
import {
  applyPlanChanges,
  recordDecision,
} from '../../modules/decisions/service.js';
import type { EventHandler } from './index.js';
import { runSecretValues } from './task-row.js';

/**
 * The arbiter or the user decided: saves the decision, applies its plan changes and, for the
 * arbiter's decision on an escalation, resolves the escalation. Without an escalation (an assumption answering a planning question,
 * for instance) the decision is the arbiter's. The task's state is whatever
 * the engine reports next. A repeated decision id, or one for another run's escalation or
 * question, is logged and skipped.
 */
export const decisionMade: EventHandler<'decision_made'> = async (
  ctx,
  event,
) => {
  const warn = (why: string) =>
    ctx.deps.logger.warn(
      { runId: ctx.run.id, type: event.type, id: event.decisionId },
      `decision_made skipped: ${why}`,
    );

  let escalation: typeof escalations.$inferSelect | null = null;
  if (event.escalationId) {
    const [row] = await ctx.tx
      .select()
      .from(escalations)
      .where(
        and(
          eq(escalations.id, event.escalationId),
          eq(escalations.runId, ctx.run.id),
        ),
      )
      .for('update');
    if (!row) return warn("the escalation isn't the run's");
    escalation = row;
  }
  if (event.questionId) {
    const [q] = await ctx.tx
      .select({ id: questions.id })
      .from(questions)
      .where(
        and(
          eq(questions.id, event.questionId),
          eq(questions.runId, ctx.run.id),
        ),
      )
      .limit(1);
    if (!q) return warn("the question isn't the run's");
  }
  const decidedBy = escalation ? event.decidedBy : 'arbiter';
  if (
    decidedBy === 'arbiter' &&
    escalation &&
    escalation.status !== 'reviewing' &&
    !(escalation.status === 'asked_user' && event.questionId)
  ) {
    return warn(`the escalation is ${escalation.status}`);
  }

  const secrets = await runSecretValues(ctx);
  const r = (s: string) => redact(s, secrets);
  const saved = await recordDecision(ctx.tx, ctx.run.id, {
    id: event.decisionId,
    escalationId: event.escalationId,
    questionId: event.questionId,
    decidedBy,
    action: event.action,
    summary: r(event.summary),
    reasoning: r(event.reasoning),
    guidance: event.guidance == null ? null : r(event.guidance),
    planChanges: event.planChanges,
  });
  if (!saved) return warn('the decision exists already');

  // A task added for an escalated task of a sliced run belongs to that task's slice.
  // A review step's escalation (`node`) has no task: its tasks go to no slice.
  let sliceId: string | null = null;
  if (escalation?.taskId) {
    const [task] = await ctx.tx
      .select({ sliceId: tasks.sliceId })
      .from(tasks)
      .where(eq(tasks.id, escalation.taskId))
      .limit(1);
    sliceId = task?.sliceId ?? null;
  }
  await applyPlanChanges(
    ctx.tx,
    ctx.deps,
    ctx.run.id,
    event.planChanges,
    sliceId,
  );

  if (escalation && decidedBy === 'arbiter') {
    await ctx.tx
      .update(escalations)
      .set({ status: 'resolved', resolvedAt: ctx.deps.clock.now() })
      .where(eq(escalations.id, escalation.id));
  }
};
