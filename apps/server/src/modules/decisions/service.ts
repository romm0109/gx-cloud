import type {
  DecisionAction,
  PlanChange,
} from '@graph-execution-cloud/contracts';
import {
  decisions,
  runRepos,
  taskDeps,
  tasks,
  type Tx,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, eq, inArray, max } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { appendRunEvent } from '../events/service.js';

/** Decisions (PRD 7.8): what the arbiter or the user decided about an escalation or question. */

export interface DecisionInput {
  /** The runner's uuidv7: a repeated event is a no-op. */
  id: string;
  escalationId?: string | null;
  questionId?: string | null;
  decidedBy: 'arbiter' | 'user';
  action: DecisionAction;
  summary: string;
  reasoning: string;
  guidance: string | null;
  planChanges: PlanChange[];
}

/** Inserts the decision and appends `decision.made`. Returns false when it exists already. */
export async function recordDecision(
  tx: Tx,
  runId: string,
  input: DecisionInput,
): Promise<boolean> {
  const [row] = await tx
    .insert(decisions)
    .values({
      id: input.id,
      runId,
      escalationId: input.escalationId ?? null,
      questionId: input.questionId ?? null,
      decidedBy: input.decidedBy,
      action: input.action,
      summary: input.summary,
      reasoning: input.reasoning,
      guidance: input.guidance,
      planChanges: input.planChanges,
    })
    .onConflictDoNothing({ target: decisions.id })
    .returning({ id: decisions.id });
  if (!row) return false;
  await appendRunEvent(tx, {
    runId,
    type: 'decision.made',
    data: {
      decisionId: toApiId('dec', row.id),
      decidedBy: input.decidedBy,
      action: input.action,
      escalationId: input.escalationId
        ? toApiId('esc', input.escalationId)
        : null,
      questionId: input.questionId ? toApiId('q', input.questionId) : null,
    },
  });
  return true;
}

const FINISHED = new Set(['merged', 'dropped', 'not_done']);

/**
 * Applies a decision's plan changes to the run's tasks: `add` inserts a task (next `seq`) with
 * its dependencies, `edit` updates its title and spec, `remove` drops it. A change that doesn't
 * fit (an unknown task or repo, a task that exists already) is logged and skipped.
 */
export async function applyPlanChanges(
  tx: Tx,
  deps: Pick<Deps, 'logger' | 'clock'>,
  runId: string,
  planChanges: PlanChange[],
  /**
   * The slice of the escalated task the decision is about (a sliced run): an added task joins it,
   * as the runner builds it in that slice's worktree. Without one, an added task takes the slice
   * of a task it depends on.
   */
  sliceId: string | null = null,
): Promise<void> {
  const skip = (change: PlanChange, why: string) =>
    deps.logger.warn(
      { runId, op: change.op, engineTaskId: change.engineTaskId },
      `plan change skipped: ${why}`,
    );
  const findTask = async (engineTaskId: string) => {
    const [row] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.runId, runId), eq(tasks.engineTaskId, engineTaskId)))
      .limit(1);
    return row ?? null;
  };
  const now = deps.clock.now();

  for (const change of planChanges) {
    if (change.op === 'add') {
      if (await findTask(change.engineTaskId)) {
        skip(change, 'the task exists already');
        continue;
      }
      const [repo] = await tx
        .select({ id: runRepos.id })
        .from(runRepos)
        .where(
          and(eq(runRepos.runId, runId), eq(runRepos.fullName, change.repo)),
        )
        .limit(1);
      if (!repo) {
        skip(change, `the run has no repo ${change.repo}`);
        continue;
      }
      const depRows =
        change.dependsOn.length === 0
          ? []
          : await tx
              .select({
                id: tasks.id,
                engineTaskId: tasks.engineTaskId,
                sliceId: tasks.sliceId,
              })
              .from(tasks)
              .where(
                and(
                  eq(tasks.runId, runId),
                  inArray(tasks.engineTaskId, change.dependsOn),
                ),
              );
      if (depRows.length !== new Set(change.dependsOn).size) {
        skip(change, 'it depends on an unknown task');
        continue;
      }
      const [last] = await tx
        .select({ seq: max(tasks.seq) })
        .from(tasks)
        .where(eq(tasks.runId, runId));
      const seq = last?.seq ?? 0;
      const [row] = await tx
        .insert(tasks)
        .values({
          runId,
          seq: seq + 1,
          engineTaskId: change.engineTaskId,
          runRepoId: repo.id,
          sliceId:
            sliceId ?? depRows.find((d) => d.sliceId !== null)?.sliceId ?? null,
          title: change.title,
          spec: change.spec,
          state: 'not_started',
          provider: 'claude',
        })
        .returning({ id: tasks.id });
      if (depRows.length > 0) {
        await tx
          .insert(taskDeps)
          .values(depRows.map((d) => ({ taskId: row!.id, dependsOnId: d.id })));
      }
      await appendRunEvent(tx, {
        runId,
        taskId: row!.id,
        type: 'task.state',
        data: { from: null, to: 'not_started' },
      });
    } else if (change.op === 'edit') {
      const task = await findTask(change.engineTaskId);
      if (!task) {
        skip(change, 'unknown task');
        continue;
      }
      await tx
        .update(tasks)
        .set({
          ...(change.title !== undefined ? { title: change.title } : {}),
          ...(change.spec !== undefined ? { spec: change.spec } : {}),
          updatedAt: now,
        })
        .where(eq(tasks.id, task.id));
      if (change.dependsOn !== undefined) {
        // The runner already dropped unknown, self and cycle-closing dependencies.
        const wanted = change.dependsOn.filter(
          (d) => d !== change.engineTaskId,
        );
        const depRows =
          wanted.length === 0
            ? []
            : await tx
                .select({ id: tasks.id })
                .from(tasks)
                .where(
                  and(
                    eq(tasks.runId, runId),
                    inArray(tasks.engineTaskId, wanted),
                  ),
                );
        await tx.delete(taskDeps).where(eq(taskDeps.taskId, task.id));
        if (depRows.length > 0) {
          await tx
            .insert(taskDeps)
            .values(
              depRows.map((d) => ({ taskId: task.id, dependsOnId: d.id })),
            );
        }
      }
      await appendRunEvent(tx, {
        runId,
        taskId: task.id,
        type: 'task.updated',
        data: {
          title: change.title !== undefined,
          spec: change.spec !== undefined,
          ...(change.dependsOn !== undefined ? { dependsOn: true } : {}),
        },
      });
    } else {
      const task = await findTask(change.engineTaskId);
      if (!task) {
        skip(change, 'unknown task');
        continue;
      }
      if (FINISHED.has(task.state)) continue;
      await tx
        .update(tasks)
        .set({
          state: 'dropped',
          activity: null,
          finishedAt: now,
          updatedAt: now,
        })
        .where(eq(tasks.id, task.id));
      await appendRunEvent(tx, {
        runId,
        taskId: task.id,
        type: 'task.state',
        data: { from: task.state, to: 'dropped' },
      });
    }
  }
}
