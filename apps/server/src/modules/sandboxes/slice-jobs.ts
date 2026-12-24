import {
  type DestroyReason,
  runnerCommands,
  runs,
  sandboxes,
  sliceRepos,
  slices,
  tasks,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, eq, inArray, isNull, notInArray } from 'drizzle-orm';
import { nextMainSandboxStep } from './main-slices.js';
import { buildsInSliceSandboxes, buildsInMainSandbox } from './slice-mode.js';
import type { Deps } from '../../deps.js';
import { appendRunEvent } from '../events/service.js';
import { syncRunAiWait } from '../runs/ai-wait.js';
import { githubWaitFor } from '../prs/repo-access-lost.js';
import type { SandboxRow } from './service.js';
import { requestSandbox } from './admission.js';
import { readySlices, underSliceCap } from './slice-ready.js';

/**
 * Slice sandboxes, scheduled by the server (R4): one per slice, created when its parent slice
 * passed (root slices at once after planning) and destroyed when its job ends. The run moves to
 * `opening_prs` only when no slice is left to build.
 */

type SchedDeps = Pick<Deps, 'jobs' | 'logger' | 'clock' | 'config'>;

export const STOPPED_BEFORE = 'The run stopped before the slice started.';
export const sliceDidntFinish = (seq: number) => `Slice ${seq} didn't finish.`;

const LIVE_SANDBOX = ['creating', 'running', 'paused'] as const;
const BUILDING = ['running', 'testing'] as const;
const OPEN = ['pending', 'running', 'testing', 'recovering'] as const;

/** Whether a `hard_stop` was ever sent for the run (the compute limit hit): no slice starts after it. */
async function stopSent(tx: Tx, runId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: runnerCommands.id })
    .from(runnerCommands)
    .where(
      and(eq(runnerCommands.runId, runId), eq(runnerCommands.type, 'hard_stop')),
    )
    .limit(1);
  return Boolean(row);
}

/**
 * Queues `destroy_sandbox` for one sandbox. `destroyed_at` and `destroy_reason` are set at once,
 * so the sandbox no longer counts as live (`liveSliceSandboxes`); the job marks the row `destroyed`.
 */
export async function destroySandboxRow(
  tx: Tx,
  deps: Pick<Deps, 'jobs' | 'clock'>,
  sandbox: Pick<
    SandboxRow,
    'id' | 'runId' | 'generation' | 'job' | 'sliceId' | 'providerSandboxId' | 'status'
  >,
  reason: DestroyReason,
): Promise<void> {
  if (sandbox.status === 'destroyed') return;
  const [gone] = await tx
    .update(sandboxes)
    .set({ destroyedAt: deps.clock.now(), destroyReason: reason })
    .where(and(eq(sandboxes.id, sandbox.id), isNull(sandboxes.destroyedAt)))
    .returning({ waitingForAiSince: sandboxes.waitingForAiSince });
  // A dead sandbox doesn't keep the run waiting for the AI provider.
  if (gone?.waitingForAiSince) await syncRunAiWait(tx, sandbox.runId, deps.clock.now());
  await deps.jobs.add(
    tx,
    'destroy_sandbox',
    {
      runId: sandbox.runId,
      generation: sandbox.generation,
      job: sandbox.job,
      sliceId: sandbox.sliceId,
      sandboxId: sandbox.id,
      providerId: sandbox.providerSandboxId,
      reason,
    },
    { jobKey: `destroy_sandbox:${sandbox.runId}:${sandbox.id}` },
  );
}

/**
 * A slice that never runs: `skipped` with the reason, its tasks `not_done`, and a `slice.state`
 * event for the live page.
 */
export async function skipSlice(
  tx: Tx,
  deps: Pick<Deps, 'clock'>,
  runId: string,
  slice: { id: string; seq: number; state: string },
  reason: string,
): Promise<void> {
  const now = deps.clock.now();
  await tx
    .update(slices)
    .set({ state: 'skipped', failureReason: reason, updatedAt: now })
    .where(eq(slices.id, slice.id));
  await tx
    .update(sliceRepos)
    .set({ notDoneReason: reason })
    .where(eq(sliceRepos.sliceId, slice.id));
  await appendRunEvent(tx, {
    runId,
    type: 'slice.state',
    data: { sliceSeq: slice.seq, from: slice.state, to: 'skipped', reason },
  });
  const changed = await tx
    .update(tasks)
    .set({ state: 'not_done', activity: null, finishedAt: now, updatedAt: now })
    .where(
      and(
        eq(tasks.runId, runId),
        eq(tasks.sliceId, slice.id),
        notInArray(tasks.state, ['merged', 'dropped', 'not_done']),
      ),
    )
    .returning({ id: tasks.id });
  for (const t of changed)
    await appendRunEvent(tx, {
      runId,
      taskId: t.id,
      type: 'task.state',
      data: { to: 'not_done' },
    });
}

/** Every pending slice below `seq` is skipped (`Slice <seq> didn't finish.`). */
export async function skipDescendants(
  tx: Tx,
  deps: Pick<Deps, 'clock'>,
  runId: string,
  failedSeq: number,
): Promise<void> {
  const rows = await tx.select().from(slices).where(eq(slices.runId, runId));
  const failed = rows.find((s) => s.seq === failedSeq);
  if (!failed) return;
  const below = new Set<string>([failed.id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const s of rows)
      if (s.parentSliceId && below.has(s.parentSliceId) && !below.has(s.id)) {
        below.add(s.id);
        grew = true;
      }
  }
  for (const s of rows)
    if (s.id !== failed.id && below.has(s.id) && s.state === 'pending')
      await skipSlice(tx, deps, runId, s, sliceDidntFinish(failedSeq));
}

/**
 * Creates the sandbox of every slice that can start: pending, no live sandbox, and its parent
 * `passed` (or none). Idempotent: a slice with a live sandbox row, or whose `create_sandbox` job is
 * queued (`jobKey`), isn't created twice. After a `hard_stop` nothing starts: the pending
 * slices are skipped. While GitHub access is revoked (or a repo is lost) nothing starts either:
 * they wait for GitHub.
 * Does nothing unless the run is `running`.
 */
export async function scheduleSlices(
  tx: Tx,
  deps: SchedDeps & Pick<Deps, 'clock'>,
  runId: string,
): Promise<string[]> {
  const [run] = await tx
    .select({
      status: runs.status,
      accessMode: runs.accessMode,
      provider: runs.provider,
      userId: runs.userId,
      githubBlockedAt: runs.githubBlockedAt,
      githubHoldReason: runs.githubHoldReason,
      githubHoldRepo: runs.githubHoldRepo,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .for('update');
  if (!run || run.status !== 'running') return [];
  // A Codex subscription run builds in its main sandbox, one slice at a time (`main-slices.ts`).
  if (!buildsInSliceSandboxes(run)) {
    await nextMainSandboxStep(tx, deps, runId);
    return [];
  }
  const rows = await tx.select().from(slices).where(eq(slices.runId, runId));
  if (rows.length === 0) return [];
  const sliceSandboxes = await tx
    .select({
      sliceId: sandboxes.sliceId,
      generation: sandboxes.generation,
      status: sandboxes.status,
      destroyedAt: sandboxes.destroyedAt,
    })
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'slice')));
  // A slice with a live sandbox has it already. One whose sandboxes all ended (a resumed run, R9)
  // gets the next generation, which restores the slice's checkpoint.
  const have = new Set(
    sliceSandboxes
      .filter(
        (s) =>
          (LIVE_SANDBOX as readonly string[]).includes(s.status) && !s.destroyedAt,
      )
      .map((s) => s.sliceId),
  );
  const lastGeneration = new Map<string, number>();
  for (const s of sliceSandboxes)
    if (s.sliceId)
      lastGeneration.set(
        s.sliceId,
        Math.max(lastGeneration.get(s.sliceId) ?? 0, s.generation),
      );
  const stopped = await stopSent(tx, runId);
  // A new sandbox couldn't download the repo (GitHub revoked, or a repo lost, R4.5): the slice
  // starts once GitHub is back.
  const revoked = (await githubWaitFor(tx, { id: runId, ...run })) !== null;
  const created: string[] = [];
  // The run's live slice sandboxes plus the ones queued in this pass count against the cap.
  let count = have.size;
  for (const s of readySlices(rows, have)) {
    if (stopped) {
      await skipSlice(tx, deps, runId, s, STOPPED_BEFORE);
      continue;
    }
    if (revoked) continue;
    if (!underSliceCap(deps.config.SLICE_SANDBOXES_PER_RUN, count)) break;
    const last = lastGeneration.get(s.id);
    const generation = (last ?? 0) + 1;
    await requestSandbox(
      tx,
      deps,
      'started',
      // A slice whose sandboxes all ended (a resumed run) isn't recovered: same restart count.
      { runId, generation, job: 'slice', sliceId: s.id, ...(last ? { keepRestarts: true } : {}) },
      { jobKey: `create_sandbox:${runId}:slice:${s.id}:${generation}` },
    );
    created.push(s.id);
    count++;
    deps.logger.info({ runId, sliceSeq: s.seq }, 'slice sandbox queued');
  }
  return created;
}

/** Whether some slice still has to be built: pending, or running or testing in its sandbox. */
export async function slicesLeft(tx: Tx, runId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: slices.id })
    .from(slices)
    .where(
      and(eq(slices.runId, runId), inArray(slices.state, [...OPEN])),
    )
    .limit(1);
  return rows.length > 0;
}

/** The run's slice sandboxes that are up (or coming up). */
export async function liveSliceSandboxes(
  tx: Tx,
  runId: string,
): Promise<SandboxRow[]> {
  return tx
    .select()
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, runId),
        eq(sandboxes.job, 'slice'),
        inArray(sandboxes.status, [...LIVE_SANDBOX]),
        isNull(sandboxes.destroyedAt),
      ),
    );
}

/**
 * Whether some slice is in its build/test step (R9): its slice is `running` or `testing` and its
 * slice sandbox is live, or, in a Codex subscription run, the main sandbox that builds it is.
 */
export async function anySliceBuilding(tx: Tx, runId: string): Promise<boolean> {
  const [run] = await tx
    .select({ provider: runs.provider, accessMode: runs.accessMode })
    .from(runs)
    .where(eq(runs.id, runId));
  if (run && buildsInMainSandbox(run)) {
    const [building] = await tx
      .select({ id: slices.id })
      .from(slices)
      .where(and(eq(slices.runId, runId), inArray(slices.state, [...BUILDING])))
      .limit(1);
    const [main] = await tx
      .select({ id: sandboxes.id })
      .from(sandboxes)
      .where(
        and(
          eq(sandboxes.runId, runId),
          eq(sandboxes.job, 'main'),
          inArray(sandboxes.status, ['creating', 'running']),
          isNull(sandboxes.destroyedAt),
        ),
      )
      .limit(1);
    return Boolean(building && main);
  }
  const rows = await tx
    .select({ id: slices.id })
    .from(slices)
    .innerJoin(sandboxes, eq(sandboxes.sliceId, slices.id))
    .where(
      and(
        eq(slices.runId, runId),
        inArray(slices.state, [...BUILDING]),
        eq(sandboxes.job, 'slice'),
        inArray(sandboxes.status, [...LIVE_SANDBOX]),
        isNull(sandboxes.destroyedAt),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
