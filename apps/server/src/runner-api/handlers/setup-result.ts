import { repoSetups, runRepos } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { appendRunEvent } from '../../modules/events/service.js';
import { getRepoSecrets } from '../../modules/repos/service.js';
import type { EventHandler } from './index.js';
import { findRunRepo } from './run-repo.js';

/** The spec format version saved in `repo_setups.spec_version`. */
export const SETUP_SPEC_VERSION = 1;

/**
 * A repo's setup finished. Records where it came from and the tests that already failed (the baseline); saves a
 * setup the agent made (never one holding a secret value), or marks the saved one as working.
 */
export const setupResult: EventHandler<'setup_result'> = async (ctx, event) => {
  const runRepo = await findRunRepo(ctx, event.runRepoId, event.type);
  if (!runRepo) return;
  const now = ctx.deps.clock.now();

  await ctx.tx
    .update(runRepos)
    .set({
      setupSource: event.source,
      baselineFailures: event.baselineFailures,
      setupProblem: event.problem ?? null,
    })
    .where(eq(runRepos.id, runRepo.id));

  // The repo was unselected during the run: there's nowhere to save a setup.
  if (event.ok && runRepo.repoId) {
    if (event.source === 'agent' && event.spec) {
      const secrets = Object.values(
        await getRepoSecrets(ctx.tx, runRepo.repoId, ctx.deps.crypto),
      );
      const json = JSON.stringify(event.spec);
      if (secrets.some((s) => s.length > 0 && json.includes(s))) {
        ctx.deps.logger.warn(
          { runId: ctx.run.id, runRepoId: runRepo.id },
          'the setup agent’s spec holds a test secret value, not saving it',
        );
      } else {
        const values = {
          spec: event.spec,
          specVersion: SETUP_SPEC_VERSION,
          createdByRunId: ctx.run.id,
          lastSucceededAt: now,
          updatedAt: now,
        };
        await ctx.tx
          .insert(repoSetups)
          .values({ repoId: runRepo.repoId, ...values, createdAt: now })
          .onConflictDoUpdate({ target: repoSetups.repoId, set: values });
      }
    } else if (event.source === 'saved') {
      await ctx.tx
        .update(repoSetups)
        .set({ lastSucceededAt: now, updatedAt: now })
        .where(eq(repoSetups.repoId, runRepo.repoId));
    }
  }

  await appendRunEvent(ctx.tx, {
    runId: ctx.run.id,
    type: 'repo.setup',
    data: {
      runRepoId: runRepo.id,
      source: event.source,
      baselineFailures: event.baselineFailures,
      problem: event.problem,
    },
  });
};
