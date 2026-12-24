import {
  JOINT_REPO,
  PlannedTestCaseConfig,
  TestPlanCaseResult,
  testPlanResult,
  type FinishedSliceRepo,
  type RunnerEvent,
} from '@graph-execution-cloud/contracts';
import {
  runnerCommands,
  runRepos,
  runs,
  sliceRepos,
  slices,
  tasks,
} from '@graph-execution-cloud/db';
import { and, eq, inArray, notInArray } from 'drizzle-orm';
import { syncSliceCounting } from '../../modules/runs/compute.js';
import {
  destroySandboxRow,
  liveSliceSandboxes,
  scheduleSlices,
  skipDescendants,
  slicesLeft,
} from '../../modules/sandboxes/slice-jobs.js';
import {
  queuePublishSlice,
  settlePublishedRun,
} from '../../modules/prs/slice-publish.js';
import { finishMainStep } from '../../modules/sandboxes/main-slices.js';
import { buildsInMainSandbox } from '../../modules/sandboxes/slice-mode.js';
import { finished } from './finished.js';
import type { EventContext, EventHandler } from './index.js';
import { sliceReady } from './slice-ready.js';
import { sliceState } from './slice-state.js';
import { recordSliceFiles } from './metrics.js';

/**
 * A slice sandbox's job is over (R4). The slice's repos are saved as `slice_ready` saves them
 * (a passed slice gets its demo sandbox; its Ready PRs open from its bundle once the demo is in,
 * `publish_slice`); a failed slice's merged
 * tasks, bundled for its draft PR, are `pending` and their `publish_slice` is queued. The sandbox
 * is destroyed, a failed slice's children are skipped, the slices whose parent passed get their
 * sandboxes, and compute counting follows the slices still building. When no slice is left to
 * build, the run moves to `opening_prs` (`finishSlicedRun`), and it ends once nothing is left to
 * publish (`settlePublishedRun`).
 */
export const sliceFinished: EventHandler<'slice_finished'> = async (
  ctx,
  event,
) => {
  // What each repo's branch changed (run metrics), whatever happens below.
  await recordSliceFiles(ctx, event.repos);
  const { tx, deps } = ctx;
  const runId = ctx.run.id;
  const [slice] = await tx
    .select()
    .from(slices)
    .where(and(eq(slices.runId, runId), eq(slices.seq, event.sliceSeq)))
    .limit(1);
  if (!slice) {
    deps.logger.warn(
      { runId, sliceSeq: event.sliceSeq },
      "slice_finished for a slice the run doesn't have, skipped",
    );
    return;
  }
  const now = deps.clock.now();

  if (event.state === 'passed') {
    // Idempotent: normally `slice_ready` came first.
    await sliceReady(ctx, {
      type: 'slice_ready',
      sliceSeq: event.sliceSeq,
      repos: event.repos,
    });
  } else {
    // A failed slice's bundle of merged tasks is published as one draft PR.
    const rows = await tx
      .select()
      .from(sliceRepos)
      .where(eq(sliceRepos.sliceId, slice.id));
    let queue = false;
    for (const r of event.repos) {
      const row = rows.find((x) => x.runRepoId === r.runRepoId);
      if (!row || row.publishState !== null) continue;
      await tx
        .update(sliceRepos)
        .set({
          bundleKey: r.bundleKey,
          finalBaseSha: r.finalBaseSha ?? null,
          setupFileAdded: r.setupFileAdded,
          ...(r.bundleKey ? { publishState: 'pending' as const, publishError: null } : {}),
        })
        .where(eq(sliceRepos.id, row.id));
      if (r.bundleKey) queue = true;
    }
    if (queue) await queuePublishSlice(tx, deps, runId, event.sliceSeq);
  }
  for (const r of event.repos)
    if (r.testCases)
      await tx
        .update(sliceRepos)
        .set({ testCases: r.testCases })
        .where(
          and(
            eq(sliceRepos.sliceId, slice.id),
            eq(sliceRepos.runRepoId, r.runRepoId),
          ),
        );

  await sliceState(ctx, {
    type: 'slice_state',
    sliceSeq: event.sliceSeq,
    state: event.state,
    ...(event.reason !== undefined ? { reason: event.reason } : {}),
  });
  // The job is over: its sandbox is destroyed (the runner exits on its own).
  if (ctx.sandbox.job === 'slice' && ctx.sandbox.sliceId === slice.id) {
    await destroySandboxRow(tx, deps, ctx.sandbox, 'slice_finished');
  }
  // A Codex subscription run's main sandbox built it (`build_slice`): its next step can go out.
  if (ctx.sandbox.job === 'main' && buildsInMainSandbox(ctx.run))
    await finishMainStep(tx, deps, ctx.sandbox, 'build_slice', event.sliceSeq);
  if (event.state === 'failed')
    await skipDescendants(tx, deps, runId, event.sliceSeq);
  await syncSliceCounting(tx, runId, now);
  await scheduleSlices(tx, deps, runId);
  await finishSlicedRun(ctx);
  // A run already wrapping up (a cancel) ends here once nothing is left to publish.
  await settlePublishedRun(tx, deps, runId);
};

/**
 * Moves a run built in slice sandboxes to `opening_prs` when no slice is left to build, as
 * `finished` does: the slices are saved, so it ends once every `publish_slice` is done
 * (`settlePublishedRun`): `done` when every slice passed, else `partial`. Does nothing while a
 * slice is pending, running or testing, or when the run isn't `running`.
 */
export async function finishSlicedRun(ctx: EventContext): Promise<void> {
  const { tx, deps } = ctx;
  const runId = ctx.run.id;
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for('update');
  if (!run || run.status !== 'running') return;
  if (await slicesLeft(tx, runId)) return;
  if ((await liveSliceSandboxes(tx, runId)).length > 0) return;

  const sliceRows = await tx
    .select()
    .from(slices)
    .where(eq(slices.runId, runId));
  const repoRows = await tx
    .select()
    .from(runRepos)
    .where(eq(runRepos.runId, runId));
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
  const seqOf = new Map(sliceRows.map((s) => [s.id, s.seq]));
  const [stop] = await tx
    .select({ payload: runnerCommands.payload })
    .from(runnerCommands)
    .where(
      and(eq(runnerCommands.runId, runId), eq(runnerCommands.type, 'hard_stop')),
    )
    .limit(1);
  const stoppedFor = (stop?.payload as { reason?: string } | undefined)?.reason;

  const notDone = (
    await tx
      .select({ id: tasks.engineTaskId })
      .from(tasks)
      .where(
        and(
          eq(tasks.runId, runId),
          notInArray(tasks.state, ['merged', 'dropped']),
        ),
      )
  ).map((t) => t.id);

  const sliceResults: FinishedSliceRepo[] = sliceRepoRows.map((r) => ({
    sliceSeq: seqOf.get(r.sliceId)!,
    runRepoId: r.runRepoId,
    bundleKey: r.bundleKey,
    setupFileAdded: r.setupFileAdded,
    ...(r.finalBaseSha ? { finalBaseSha: r.finalBaseSha } : {}),
    ...(Array.isArray(r.testCases) && r.testCases.length
      ? { testCases: r.testCases as TestPlanCaseResult[] }
      : {}),
  }));

  const event: Extract<RunnerEvent, { type: 'finished' }> = {
    type: 'finished',
    outcome: sliceRows.every((s) => s.state === 'passed') ? 'done' : 'partial',
    ...(stoppedFor === 'compute_limit' ? { reason: 'compute_limit' as const } : {}),
    notDone,
    repos: repoRows.map((r) => ({
      runRepoId: r.id,
      bundleKey: null,
      finalBaseSha: r.finalBaseSha ?? r.baseSha,
      setupFileAdded: false,
    })),
    slices: sliceResults,
    ...testPlanOf(run.plannedTestCases, sliceRows, sliceRepoRows, repoRows),
  };
  deps.logger.info(
    { runId, outcome: event.outcome, slices: sliceRows.length },
    'no slice is left to build',
  );
  await finished(ctx, event);
}

/** The run's test plan from the slices' verdicts: each case from its own slice, else `blocked`. */
function testPlanOf(
  planned: unknown[] | null,
  sliceRows: { id: string; seq: number; state: string; failureReason: string | null }[],
  sliceRepoRows: { sliceId: string; testCases: unknown[] | null }[],
  repoRows: { id: string; fullName: string }[],
): { testPlan?: ReturnType<typeof testPlanResult> } {
  const cases = (planned ?? []).flatMap((c) => {
    const p = PlannedTestCaseConfig.safeParse(c);
    return p.success ? [p.data] : [];
  });
  if (cases.length === 0) return {};
  const results = cases.map((c): TestPlanCaseResult => {
    const own = sliceRows.find((s) => s.seq === c.slice);
    const rows = sliceRepoRows.filter((r) => r.sliceId === own?.id);
    const found = rows
      .flatMap((r) =>
        (Array.isArray(r.testCases) ? r.testCases : []).flatMap((x) => {
          const p = TestPlanCaseResult.safeParse(x);
          return p.success && p.data.id === c.id ? [p.data] : [];
        }),
      )
      .at(0);
    const repo =
      c.runRepoId === null
        ? JOINT_REPO
        : (repoRows.find((r) => r.id === c.runRepoId)?.fullName ?? JOINT_REPO);
    if (found) return { ...found, repo };
    return {
      id: c.id,
      title: c.title,
      repo,
      verdict: 'blocked',
      ...(c.slice !== undefined ? { slice: c.slice } : {}),
      note:
        own?.state === 'skipped' && own.failureReason
          ? own.failureReason
          : 'The slice ended before the live tester ran',
    };
  });
  return { testPlan: testPlanResult(results) };
}
