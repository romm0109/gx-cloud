import {
  ACTIVE_RUN_STATUSES,
  runnerCommands,
  runs,
} from '@graph-execution-cloud/db';
import { and, eq, isNull } from 'drizzle-orm';
import { hasOpenQuestion } from '../../modules/questions/service.js';
import { sendCommand } from '../../modules/runs/commands.js';
import { stopCounting } from '../../modules/runs/compute.js';
import { moveRun } from '../../modules/runs/state.js';
import type { EventHandler } from './index.js';

const ACTIVE = new Set<string>(ACTIVE_RUN_STATUSES);

/**
 * Only blocked work is left (architecture 5.6). When the run waits on the user, compute
 * stops and the runner is asked to save a checkpoint (`prepare_pause`); its `checkpoint_saved`
 * then queues `pause_sandbox`. Without an open question the runner is only between steps.
 */
export const idle: EventHandler<'idle'> = async (ctx) => {
  const { tx, deps } = ctx;
  const runId = ctx.run.id;
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for('update');
  if (!run || !ACTIVE.has(run.status)) return;
  if (
    run.status !== 'waiting_for_you' &&
    !(await hasOpenQuestion(tx, runId))
  ) {
    deps.logger.info(
      { runId },
      'runner idle without an open question, ignored',
    );
    return;
  }
  // Nothing can progress without the user: the run waits for them (R8), so its step's clock stops.
  // The answer takes it back to the step that asked: the planner's questions to `planning`, an
  // escalation's to `running` (`leaveWaitingForYou`).
  if (run.status === 'running' || run.status === 'planning') {
    await moveRun(tx, runId, 'waiting_for_you', { resumeStatus: run.status }, {
      logger: deps.logger,
      now: deps.clock.now(),
    });
  }
  await stopCounting(tx, runId, deps.clock.now());
  const [pending] = await tx
    .select({ id: runnerCommands.id })
    .from(runnerCommands)
    .where(
      and(
        eq(runnerCommands.runId, runId),
        eq(runnerCommands.sandboxId, ctx.sandbox.id),
        eq(runnerCommands.type, 'prepare_pause'),
        isNull(runnerCommands.ackedAt),
      ),
    )
    .limit(1);
  // For this sandbox only: a later one would save its own, emptier checkpoint over the run's.
  if (!pending)
    await sendCommand(tx, runId, 'prepare_pause', {}, ctx.sandbox.id);
  deps.logger.info({ runId }, 'runner idle, waiting on the user: pausing');
};
