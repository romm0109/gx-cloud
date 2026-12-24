import type { DemoView } from '@graph-execution-cloud/contracts';
import {
  ACTIVE_RUN_STATUSES,
  runnerCommands,
  runs,
  sandboxes,
  sliceRepos,
  slices,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { appendRunEvent } from '../events/service.js';
import { sendCommand } from '../runs/commands.js';
import {
  DEMO_ATTEMPTS,
  DEMO_TIMEOUT_MS,
  settleDemo,
  type DemoOutcome,
} from './demo-jobs.js';
import type { SandboxRow } from './service.js';
import { skipSlice, STOPPED_BEFORE } from './slice-jobs.js';
import { buildsInMainSandbox } from './slice-mode.js';

/**
 * A Codex subscription run's slices (R4): its login can't be relayed, so its main sandbox does all
 * the work, one step at a time, as the server tells it:
 *
 * - `build_slice { sliceSeq }` for the next pending slice whose parent passed (root slices first,
 *   in `seq` order). Its `slice_finished` ends the step.
 * - `record_demo { sliceSeq }` for a passed slice whose demo isn't in, before the next build. Its
 *   `demo_finished` ends the step; a failed first attempt gets one more `record_demo`, then
 *   "No demo". The step has the demo sandbox's 40-minute deadline (`step_deadline_at`).
 *
 * Only one step runs at a time: a step is in progress while its command, sent to the newest main
 * sandbox, has no `finished_at`. A command to a lost main sandbox is forgotten: the new one gets
 * the step again (a slice still `running` builds again, a demo still missing records again).
 */

type StepDeps = Pick<Deps, 'jobs' | 'clock' | 'logger'>;
type MainDeps = StepDeps & Pick<Deps, 'config'>;

const STEP_TYPES = ['build_slice', 'record_demo'] as const;
type StepType = (typeof STEP_TYPES)[number];
const LIVE = ['creating', 'running'] as const;
const BUILDING = ['running', 'testing'] as const;
const ACTIVE = new Set<string>(ACTIVE_RUN_STATUSES);
/** A demo is recorded while the run builds, and for the last slice while its PRs open. */
const DEMO_STATUSES = new Set(['running', 'opening_prs']);

/** The run's newest main sandbox when it is live, else null. */
export async function liveMainSandbox(tx: Tx, runId: string): Promise<SandboxRow | null> {
  const [main] = await tx
    .select()
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'main')))
    .orderBy(desc(sandboxes.generation))
    .limit(1);
  if (!main || main.destroyedAt || !(LIVE as readonly string[]).includes(main.status))
    return null;
  return main;
}

/** Sends one step to the main sandbox, with its deadline (a demo's 40 minutes; none for a build). */
async function sendStep(
  tx: Tx,
  deps: StepDeps,
  runId: string,
  main: SandboxRow,
  type: StepType,
  sliceSeq: number,
): Promise<void> {
  await sendCommand(tx, runId, type, { sliceSeq }, main.id);
  await tx
    .update(sandboxes)
    .set({
      stepDeadlineAt:
        type === 'record_demo'
          ? new Date(deps.clock.now().getTime() + DEMO_TIMEOUT_MS)
          : null,
      updatedAt: deps.clock.now(),
    })
    .where(eq(sandboxes.id, main.id));
  deps.logger.info(
    { runId, sandboxId: main.id, type, sliceSeq },
    'main sandbox step sent',
  );
}

/**
 * Sends the main sandbox its next step, when nothing is in progress (see the top of the file).
 * Returns what was sent, or null. Locks the run. Does nothing for a run in another mode, a run
 * that isn't `running` (a demo: or `opening_prs`), or without a live main sandbox.
 */
export async function nextMainSandboxStep(
  tx: Tx,
  deps: StepDeps,
  runId: string,
): Promise<{ type: StepType; sliceSeq: number } | null> {
  const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update');
  if (!run || !buildsInMainSandbox(run) || !DEMO_STATUSES.has(run.status)) return null;
  const main = await liveMainSandbox(tx, runId);
  if (!main) return null;
  const sent = await tx
    .select()
    .from(runnerCommands)
    .where(
      and(
        eq(runnerCommands.runId, runId),
        eq(runnerCommands.sandboxId, main.id),
        inArray(runnerCommands.type, [...STEP_TYPES]),
      ),
    );
  if (sent.some((c) => c.finishedAt === null)) return null;
  const rows = (await tx.select().from(slices).where(eq(slices.runId, runId))).sort(
    (a, b) => a.seq - b.seq,
  );
  const step = async (type: StepType, sliceSeq: number) => {
    await sendStep(tx, deps, runId, main, type, sliceSeq);
    return { type, sliceSeq };
  };

  // A demo comes before the next build, so the slice's PRs open before the next slice starts.
  const pending = rows.length
    ? await tx
        .select({ sliceId: sliceRepos.sliceId })
        .from(sliceRepos)
        .where(
          and(
            inArray(
              sliceRepos.sliceId,
              rows.map((s) => s.id),
            ),
            eq(sliceRepos.publishState, 'pending'),
          ),
        )
    : [];
  const toPublish = new Set(pending.map((p) => p.sliceId));
  const needsDemo = rows.find((s) => s.state === 'passed' && !s.demo && toPublish.has(s.id));
  if (needsDemo) return step('record_demo', needsDemo.seq);
  if (run.status !== 'running') return null;

  // A slice that was building in a main sandbox that is gone builds again in this one.
  const unfinished = rows.find((s) => (BUILDING as readonly string[]).includes(s.state));
  if (unfinished) return step('build_slice', unfinished.seq);

  const [stop] = await tx
    .select({ id: runnerCommands.id })
    .from(runnerCommands)
    .where(and(eq(runnerCommands.runId, runId), eq(runnerCommands.type, 'hard_stop')))
    .limit(1);
  for (const s of rows) {
    if (s.state !== 'pending') continue;
    const parent = s.parentSliceId ? rows.find((p) => p.id === s.parentSliceId) : undefined;
    if (parent && parent.state !== 'passed') continue;
    // After a `hard_stop` nothing starts (as in `scheduleSlices`).
    if (stop) {
      await skipSlice(tx, deps, runId, s, STOPPED_BEFORE);
      continue;
    }
    return step('build_slice', s.seq);
  }
  return null;
}

/**
 * The step of `type` for slice `sliceSeq` is over in `sandbox` (its `slice_finished` or
 * `demo_finished`): its newest unfinished command gets `finished_at`. Returns whether there was one.
 */
export async function finishMainStep(
  tx: Tx,
  deps: Pick<Deps, 'clock'>,
  sandbox: Pick<SandboxRow, 'id' | 'runId'>,
  type: StepType,
  sliceSeq: number,
): Promise<boolean> {
  const [open] = await tx
    .select({ id: runnerCommands.id })
    .from(runnerCommands)
    .where(
      and(
        eq(runnerCommands.runId, sandbox.runId),
        eq(runnerCommands.sandboxId, sandbox.id),
        eq(runnerCommands.type, type),
        isNull(runnerCommands.finishedAt),
        sql`(${runnerCommands.payload}->>'sliceSeq')::int = ${sliceSeq}`,
      ),
    )
    .orderBy(desc(runnerCommands.createdAt))
    .limit(1);
  if (!open) return false;
  const now = deps.clock.now();
  await tx
    .update(runnerCommands)
    .set({ finishedAt: now, ackedAt: sql`coalesce(${runnerCommands.ackedAt}, ${now})` })
    .where(eq(runnerCommands.id, open.id));
  if (type === 'record_demo')
    await tx
      .update(sandboxes)
      .set({ stepDeadlineAt: null, updatedAt: now })
      .where(eq(sandboxes.id, sandbox.id));
  return true;
}

/** How many `record_demo` the slice got (its demo attempts so far, every main sandbox counted). */
async function demoAttempts(tx: Tx, runId: string, sliceSeq: number): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(runnerCommands)
    .where(
      and(
        eq(runnerCommands.runId, runId),
        eq(runnerCommands.type, 'record_demo'),
        sql`(${runnerCommands.payload}->>'sliceSeq')::int = ${sliceSeq}`,
      ),
    );
  return row?.n ?? 0;
}

/**
 * One demo attempt in the main sandbox is over, with `view` (its `demo_finished`). As in a demo
 * sandbox (`demoAttemptOver`): a recorded demo is stored and the slice's PRs open; a failed first
 * attempt gets one more `record_demo`; a failed last attempt stores "No demo: <reason>". Then the
 * next step goes out. Ignored when no `record_demo` of the slice is open in that sandbox.
 */
export async function mainDemoOver(
  tx: Tx,
  deps: MainDeps,
  sandbox: SandboxRow,
  sliceSeq: number,
  view: DemoView,
): Promise<DemoOutcome> {
  const runId = sandbox.runId;
  const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update');
  if (!(await finishMainStep(tx, deps, sandbox, 'record_demo', sliceSeq))) {
    deps.logger.warn(
      { runId, sandboxId: sandbox.id, sliceSeq },
      'demo_finished with no record_demo open in the main sandbox, ignored',
    );
    return 'ignored';
  }
  const [slice] = await tx
    .select()
    .from(slices)
    .where(and(eq(slices.runId, runId), eq(slices.seq, sliceSeq)))
    .for('update');
  if (!run || !ACTIVE.has(run.status) || !slice || slice.state !== 'passed' || slice.demo) {
    deps.logger.warn(
      { runId, sliceSeq, status: run?.status, slice: slice?.state ?? null },
      'a demo attempt ended for a slice that can’t take its demo, ignored',
    );
    await nextMainSandboxStep(tx, deps, runId);
    return 'ignored';
  }
  const attempt = await demoAttempts(tx, runId, sliceSeq);
  const failed = view.status !== 'recorded';
  if (failed && attempt < DEMO_ATTEMPTS && view.reason !== 'nothing_to_show') {
    await appendRunEvent(tx, {
      runId,
      type: 'slice.demo',
      data: { sliceSeq, status: 'retrying', reason: view.reason, attempt },
    });
    await sendStep(tx, deps, runId, sandbox, 'record_demo', sliceSeq);
    deps.logger.warn(
      { runId, sliceSeq, attempt, reason: view.reason, detail: view.detail },
      'the slice’s demo failed, recording it again in the main sandbox',
    );
    return 'retried';
  }
  const outcome = await settleDemo(tx, deps, run, slice, view, attempt);
  await nextMainSandboxStep(tx, deps, runId);
  return outcome;
}
