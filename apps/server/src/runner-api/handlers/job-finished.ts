import { goOnWithFinalPlan } from '../../modules/questions/service.js';
import { destroySandboxRow, scheduleSlices } from '../../modules/sandboxes/slice-jobs.js';
import { buildsInMainSandbox, isRelayHost } from '../../modules/sandboxes/slice-mode.js';
import type { EventHandler } from './index.js';

/**
 * The main sandbox's job is over (R4): planning is done and the runner exits (API key mode). The
 * sandbox is destroyed; the slices' sandboxes carry on. A Claude subscription run's main sandbox
 * stays up as the login relay (R6), until the run ends; a Codex subscription run's builds the
 * slices, as the server tells it (`build_slice`).
 */
export const jobFinished: EventHandler<'job_finished'> = async (ctx) => {
  if (ctx.sandbox.job !== 'main') return;
  // A resumed or recovered run whose checkpoint already held the final plan: the runner had
  // nothing left to plan, and the run is still in `planning`.
  if (await goOnWithFinalPlan(ctx.tx, ctx.deps, ctx.run))
    ctx.run = { ...ctx.run, status: 'running' };
  // A Codex subscription run's main sandbox goes on: it builds the slices (`build_slice`).
  if (buildsInMainSandbox(ctx.run)) {
    ctx.deps.logger.info(
      { runId: ctx.run.id, generation: ctx.sandbox.generation },
      'planning done, the main sandbox stays to build the slices',
    );
    // A main sandbox that came up again after a recovery gets its next step.
    await scheduleSlices(ctx.tx, ctx.deps, ctx.run.id);
    return;
  }
  if (isRelayHost(ctx.run, ctx.sandbox)) {
    ctx.deps.logger.info(
      { runId: ctx.run.id, generation: ctx.sandbox.generation },
      'planning done, the main sandbox stays as the login relay',
    );
    return;
  }
  await destroySandboxRow(ctx.tx, ctx.deps, ctx.sandbox, 'job_finished');
  ctx.deps.logger.info(
    { runId: ctx.run.id, generation: ctx.sandbox.generation },
    'main sandbox done, destroying it',
  );
};
