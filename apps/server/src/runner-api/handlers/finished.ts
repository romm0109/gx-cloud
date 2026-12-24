import {
  DemoView,
  testPlanResult,
  type DemoResult,
  type TestPlanResult,
} from '@graph-execution-cloud/contracts';
import {
  ACTIVE_RUN_STATUSES,
  runRepos,
  runs,
  sliceRepos,
  slices,
  tasks,
} from '@graph-execution-cloud/db';
import { redact } from '@graph-execution-cloud/shared';
import { and, eq, inArray, notInArray } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { appendRunEvent } from '../../modules/events/service.js';
import {
  queuePublishSlice,
  settlePublishedRun,
} from '../../modules/prs/slice-publish.js';
import { stopCounting } from '../../modules/runs/compute.js';
import { demoOrPublish } from '../../modules/sandboxes/demo-jobs.js';
import { buildsInMainSandbox } from '../../modules/sandboxes/slice-mode.js';
import { moveRun } from '../../modules/runs/state.js';
import type { EventHandler } from './index.js';
import { sliceState } from './slice-state.js';
import { runSecretValues } from './task-row.js';
import { recordSliceFiles } from './metrics.js';

const ACTIVE = new Set<string>(ACTIVE_RUN_STATUSES);
/** As the runner says it in `slice_finished`. */
const STOPPED_BEFORE_FINISH = 'The run stopped before the slice finished.';
const FINISHED_TASK_STATES = ['merged', 'dropped', 'not_done'] as const;

/** The test plan with every secret value of the run's repos hidden (PRD §9), counts recomputed from the cases. */
export function scrubTestPlan(
  plan: TestPlanResult,
  secrets: string[],
): TestPlanResult {
  const r = (s: string) => redact(s, secrets);
  return testPlanResult(
    plan.cases.map((c) => ({
      ...c,
      title: r(c.title),
      ...(c.note !== undefined ? { note: r(c.note) } : {}),
    })),
  );
}

/**
 * The build's work is over (architecture 5.7, run redesign R8): saves each repo's final base (and
 * why it isn't done when a `must` test case still fails) and the test plan's verdicts (PRD §7.4),
 * marks the tasks in `notDone` as `not_done`, stops compute (opening the PRs doesn't count, PRD
 * 7.11) and moves the run to `opening_prs`. Each slice repo's result (`slices`: the bundle of a
 * failed slice's merged tasks, the setup file, the final base and the slice's own verdicts,
 * scrubbed) goes on its `slice_repos` row; a slice repo with a bundle that isn't published yet is
 * `pending` and its `publish_slice` is queued (a failed slice's draft PR). The run ends once every
 * `publish_slice` is done (`settlePublishedRun`): `done` only when every slice passed. A partial
 * run's `reason` (for example `compute_limit`) is kept in `runs.end_reason` for that end. Ignored
 * unless the run is active.
 */
export const finished: EventHandler<'finished'> = async (ctx, event) => {
  const { tx, deps } = ctx;
  // What each slice's branch changed (run metrics), whatever happens below.
  await recordSliceFiles(ctx, event.slices ?? []);
  const runId = ctx.run.id;
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for('update');
  if (!run || !ACTIVE.has(run.status)) {
    deps.logger.warn(
      { runId, status: run?.status },
      'finished for a run that isn’t active, ignored',
    );
    return;
  }
  const now = deps.clock.now();

  const rows = await tx
    .select({ id: runRepos.id })
    .from(runRepos)
    .where(eq(runRepos.runId, runId));
  const known = new Set(rows.map((r) => r.id));
  const repos = event.repos.filter((r) => known.has(r.runRepoId));
  const sliceRows = await tx
    .select({ id: slices.id, seq: slices.seq, state: slices.state })
    .from(slices)
    .where(eq(slices.runId, runId));
  const sliceRepoRows = sliceRows.length
    ? await tx
        .select()
        .from(sliceRepos)
        .where(
          inArray(
            sliceRepos.sliceId,
            sliceRows.map((s) => s.id),
          ),
        )
    : [];
  const rowOf = (r: { sliceSeq: number; runRepoId: string }) => {
    const slice = sliceRows.find((s) => s.seq === r.sliceSeq);
    return slice
      ? sliceRepoRows.find((x) => x.sliceId === slice.id && x.runRepoId === r.runRepoId)
      : undefined;
  };
  const sliceResults = (event.slices ?? []).filter((r) => rowOf(r));
  const secrets =
    event.testPlan ||
    repos.some((r) => r.notDoneReason) ||
    sliceResults.some((r) => r.testCases?.length)
      ? await runSecretValues(ctx)
      : [];
  for (const r of repos) {
    await tx
      .update(runRepos)
      .set({
        finalBaseSha: r.finalBaseSha,
        notDoneReason: r.notDoneReason
          ? redact(r.notDoneReason, secrets)
          : null,
      })
      .where(eq(runRepos.id, r.runRepoId));
  }
  if (event.testPlan) {
    const testPlan = scrubTestPlan(event.testPlan, secrets);
    await tx.update(runs).set({ testPlan }).where(eq(runs.id, runId));
    ctx.run = { ...ctx.run, testPlan };
  }

  // Each slice repo's result. One published when its slice passed (`slice_ready`) keeps its PR;
  // a bundle not published yet (a failed slice's merged tasks) is published as a draft.
  const toPublish = new Set<number>();
  for (const r of sliceResults) {
    const row = rowOf(r)!;
    const testCases = r.testCases?.length
      ? scrubTestPlan(testPlanResult(r.testCases), secrets).cases
      : null;
    const publish = row.publishState === null && r.bundleKey !== null;
    if (!publish && !testCases) continue;
    await tx
      .update(sliceRepos)
      .set({
        ...(testCases ? { testCases } : {}),
        ...(publish
          ? {
              bundleKey: r.bundleKey,
              finalBaseSha: r.finalBaseSha ?? null,
              setupFileAdded: r.setupFileAdded,
              publishState: 'pending' as const,
              publishError: null,
            }
          : {}),
      })
      .where(eq(sliceRepos.id, row.id));
    if (publish) toPublish.add(r.sliceSeq);
  }

  // Done when every slice passed, else partial (a cancel is always partial).
  const outcome: 'done' | 'partial' =
    sliceRows.length > 0 &&
    sliceRows.every((s) => s.state === 'passed') &&
    event.reason !== 'user_cancelled'
      ? 'done'
      : 'partial';
  await stopCounting(tx, runId, now);
  if (event.notDone.length > 0) {
    const changed = await tx
      .update(tasks)
      .set({
        state: 'not_done',
        activity: null,
        finishedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(tasks.runId, runId),
          inArray(tasks.engineTaskId, event.notDone),
          notInArray(tasks.state, [...FINISHED_TASK_STATES]),
        ),
      )
      .returning({ id: tasks.id });
    for (const t of changed) {
      await appendRunEvent(tx, {
        runId,
        taskId: t.id,
        type: 'task.state',
        data: { to: 'not_done' },
      });
    }
  }

  const patch =
    outcome === 'partial' && event.reason
      ? { endReason: event.reason }
      : {};
  if (run.status !== 'opening_prs') {
    await moveRun(tx, runId, 'opening_prs', patch, {
      logger: deps.logger,
      now,
    });
    ctx.run = { ...ctx.run, ...patch, status: 'opening_prs' };
  } else if (patch.endReason) {
    await tx.update(runs).set(patch).where(eq(runs.id, runId));
  }
  await appendRunEvent(tx, {
    runId,
    type: 'run.finished',
    data: {
      outcome,
      reason: event.reason ?? null,
      notDone: event.notDone,
      ...(event.testPlan
        ? {
            testPlan: {
              passed: event.testPlan.passed,
              failed: event.testPlan.failed,
              blocked: event.testPlan.blocked,
              waived: event.testPlan.waived ?? 0,
            },
          }
        : {}),
    },
  });

  // A cancelled Codex subscription run whose main sandbox was replaced: the new one builds nothing,
  // so the slice the lost one was building ends here.
  if (run.cancelRequestedAt && buildsInMainSandbox(run))
    for (const s of sliceRows)
      if (s.state === 'running' || s.state === 'testing')
        await sliceState(ctx, {
          type: 'slice_state',
          sliceSeq: s.seq,
          state: 'failed',
          reason: STOPPED_BEFORE_FINISH,
        });

  // A passed slice's PRs open after its demo (R13); a failed slice's draft PR at once.
  for (const seq of [...toPublish].sort((a, b) => a - b)) {
    if (sliceRows.find((s) => s.seq === seq)?.state === 'passed')
      await demoOrPublish(tx, deps, runId, seq);
    else await queuePublishSlice(tx, deps, runId, seq);
  }
  // Nothing left to publish: the run ends now; else its last `publish_slice` ends it.
  await settlePublishedRun(tx, deps, runId);
  deps.logger.info(
    { runId, outcome, reason: event.reason ?? null, publishing: [...toPublish] },
    'the build finished, publishing the PRs',
  );
};

/** A demo view with no manifest: the result, with empty lists. */
export const viewOfResult = (result: DemoResult): DemoView => ({
  ...result,
  plan: null,
  videos: [],
  gifKey: null,
  api: [],
  cli: [],
  mocked: [],
  problems: [],
});

/** Where a run's demo objects go: `runs/<id>/demo/`, or `runs/<id>/demo/s<seq>/` for a slice's demo. */
export const demoPrefix = (runId: string, sliceSeq?: number): string =>
  sliceSeq === undefined
    ? `runs/${runId}/demo/`
    : `runs/${runId}/demo/s${sliceSeq}/`;

/**
 * The published demo of a `finished` event: the manifest the runner uploaded (already in its
 * published form), with the event's result. Only keys under the run's `demo/` folder (a slice's
 * demo: under the slice's own `demo/s<seq>/` folder) are kept. A missing or unreadable manifest
 * leaves the result with empty lists.
 */
export async function demoView(
  deps: Deps,
  runId: string,
  result: DemoResult,
  sliceSeq?: number,
): Promise<DemoView> {
  const prefix = demoPrefix(runId, sliceSeq);
  const { manifestKey } = result;
  if (manifestKey === null) return viewOfResult(result);
  if (!manifestKey.startsWith(prefix)) {
    deps.logger.warn(
      { runId, manifestKey },
      'demo manifest outside the run’s demo folder, ignored',
    );
    return viewOfResult(result);
  }
  let parsed: DemoView | null = null;
  try {
    const body = await deps.store.get(manifestKey);
    const res = body
      ? DemoView.safeParse(JSON.parse(body.toString('utf8')))
      : null;
    if (res?.success) parsed = res.data;
    else
      deps.logger.warn(
        { runId, manifestKey, found: Boolean(body) },
        'demo manifest missing or invalid',
      );
  } catch (err) {
    deps.logger.warn(
      { runId, manifestKey, err },
      'could not read the demo manifest',
    );
  }
  if (!parsed) return viewOfResult(result);
  return {
    ...parsed,
    ...result,
    videos: parsed.videos.filter((v) => v.videoKey.startsWith(prefix)),
    gifKey: parsed.gifKey?.startsWith(prefix) ? parsed.gifKey : null,
  };
}
