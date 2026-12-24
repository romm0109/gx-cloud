import type { PlannedSlice } from '@graph-execution-cloud/contracts';
import { runs } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { endRun } from '../../modules/runs/service.js';
import { moveRun } from '../../modules/runs/state.js';
import { REPLACED_AFTER_START, saveTasks } from '../../modules/runs/tasks.js';
import { scheduleSlices } from '../../modules/sandboxes/slice-jobs.js';
import type { EventHandler } from './index.js';

export const INVALID_PLAN_DETAIL =
  "Planning produced an invalid task list. This run's hours are refunded.";

/** The statuses in which feedback may replace the task list (before any work starts). */
const REPLACEABLE = new Set(['planning', 'waiting_for_you']);

/**
 * The planner's task list: saved as the run's tasks and its slices (every run is sliced, run
 * redesign R8), or the run fails when it breaks a rule. A list without `slices` (an older runner)
 * is one slice holding every task, as the planner plans a run it doesn't split.
 * Without task approval the run moves on to `running`; with it, the run stays in `planning`
 * until the approval question opens. A list that `replaces` the earlier one (after
 * feedback) is ignored once a task started or outside planning.
 */
export const tasksPlanned: EventHandler<'tasks_planned'> = async (
  ctx,
  event,
) => {
  const [run] = await ctx.tx
    .select()
    .from(runs)
    .where(eq(runs.id, ctx.run.id))
    .for('update');
  if (!run) return;
  if (event.replaces && !REPLACEABLE.has(run.status)) {
    ctx.deps.logger.warn(
      { runId: run.id, status: run.status },
      'tasks_planned replaces the list outside planning, ignored',
    );
    return;
  }

  const oneSlice = event.slices === undefined;
  const tasks = oneSlice ? event.tasks.map((t) => ({ ...t, sliceSeq: 1 })) : event.tasks;
  const slices: PlannedSlice[] = event.slices ?? [
    {
      seq: 1,
      title: run.title,
      summary: 'Everything the PRD asks for.',
      parentSeq: null,
      repos: [...new Set(event.tasks.map((t) => t.runRepoId))],
    },
  ];
  const result = await saveTasks(ctx.tx, run, tasks, {
    replaces: event.replaces,
    slices,
  });
  if (!result.saved) {
    if (result.problem === REPLACED_AFTER_START) {
      ctx.deps.logger.warn(
        { runId: run.id },
        'tasks_planned replaces the list after a task started, ignored',
      );
      return;
    }
    ctx.deps.logger.error(
      { runId: run.id, problem: result.problem },
      'the planner produced an invalid task list',
    );
    await endRun(ctx.tx, ctx.deps, run.id, {
      status: 'failed',
      endReason: 'internal_error',
      endDetail: INVALID_PLAN_DETAIL,
    });
    return;
  }

  // The slice sandboxes get the planner's test cases (R4).
  if (event.testCases)
    await ctx.tx
      .update(runs)
      .set({ plannedTestCases: event.testCases })
      .where(eq(runs.id, run.id));

  if (!run.taskApproval && run.status === 'planning') {
    await moveRun(ctx.tx, run.id, 'running', {}, { logger: ctx.deps.logger });
    ctx.run = { ...ctx.run, status: 'running' };
    // Root slices get their sandboxes at once (R4).
    await scheduleSlices(ctx.tx, ctx.deps, run.id);
  }
};
