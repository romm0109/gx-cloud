import { appendRunEvent } from '../../modules/events/service.js';
import type { EventHandler } from './index.js';
import { findRunRepo } from './run-repo.js';

/** A repo was cloned at the run's base commit. */
export const cloneDone: EventHandler<'clone_done'> = async (ctx, event) => {
  const runRepo = await findRunRepo(ctx, event.runRepoId, event.type);
  if (!runRepo) return;
  await appendRunEvent(ctx.tx, {
    runId: ctx.run.id,
    type: 'repo.cloned',
    data: { runRepoId: runRepo.id },
  });
};
