import { slices } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { demoAttemptOver } from '../../modules/sandboxes/demo-jobs.js';
import { mainDemoOver } from '../../modules/sandboxes/main-slices.js';
import { buildsInMainSandbox } from '../../modules/sandboxes/slice-mode.js';
import { demoView } from './finished.js';
import type { EventHandler } from './index.js';

/**
 * A demo sandbox's result (run redesign R13): the demo of its passed slice, recorded or skipped.
 * The published demo (the manifest the runner uploaded, only the slice's own `demo/s<seq>/`
 * objects) goes to `demoAttemptOver`, which destroys the sandbox and then opens the slice's PRs
 * with the demo (`publish_slice`), retries the demo once in a new demo sandbox, or opens them with
 * "No demo: <reason>" and one `demo_skipped`. Ignored from any other sandbox, or for another slice.
 */
export const demoFinished: EventHandler<'demo_finished'> = async (ctx, event) => {
  const { tx, deps, sandbox } = ctx;
  const runId = ctx.run.id;
  // A Codex subscription run records its demos in the main sandbox (`record_demo`).
  if (sandbox.job === 'main' && buildsInMainSandbox(ctx.run)) {
    const view = await demoView(deps, runId, event.demo, event.sliceSeq);
    await mainDemoOver(tx, deps, sandbox, event.sliceSeq, view);
    return;
  }
  const [slice] = sandbox.sliceId
    ? await tx
        .select({ seq: slices.seq })
        .from(slices)
        .where(eq(slices.id, sandbox.sliceId))
        .limit(1)
    : [];
  if (sandbox.job !== 'demo' || !slice || slice.seq !== event.sliceSeq) {
    deps.logger.warn(
      { runId, job: sandbox.job, sliceSeq: event.sliceSeq, own: slice?.seq ?? null },
      'demo_finished from a sandbox that doesn’t record this slice’s demo, ignored',
    );
    return;
  }
  const view = await demoView(deps, runId, event.demo, event.sliceSeq);
  await demoAttemptOver(tx, deps, sandbox, view);
};
