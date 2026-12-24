import { randomBytes } from 'node:crypto';
import type { DemoReason, DemoView } from '@graph-execution-cloud/contracts';
import {
  ACTIVE_RUN_STATUSES,
  runs,
  sandboxes,
  sliceRepos,
  slices,
  type Tx,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { appendRunEvent } from '../events/service.js';
import { githubWaitFor } from '../prs/repo-access-lost.js';
import { notify } from '../notifications/service.js';
import { demoSkipReason } from '../prs/description.js';
import { queuePublishSlice } from '../prs/slice-publish.js';
import type { SandboxRow } from './service.js';
import { destroySandboxRow } from './slice-jobs.js';
import { buildsInMainSandbox } from './slice-mode.js';
import { requestSandbox, type AdmissionDeps } from './admission.js';

/**
 * Demo sandboxes (run redesign R4, R13): each passed slice's demo records alone in its own
 * sandbox (`job = 'demo'`), never next to an engine or another app. The slice's PRs open only once
 * its demo is in (`publish_slice`), Ready with the demo in their first description:
 *
 * - a slice passes → one demo sandbox (`scheduleDemo`, attempt 1), with a 40-minute deadline
 *   (`step_deadline_at`, the watchdog's);
 * - a recorded demo → `publish_slice`;
 * - a failed attempt 1 (its `demo_finished`, its runner's error, the watchdog) → one new demo
 *   sandbox (attempt 2);
 * - a failed attempt 2, or a demo with nothing to show → "No demo: <reason>" on the slice,
 *   `publish_slice`, and one `demo_skipped`.
 *
 * None of it changes the run's status: it stays `running` while other slices build, and it ends
 * once nothing is left to publish (`settlePublishedRun` waits for the slice repos still `pending`).
 */

/** A demo sandbox's deadline, from its creation. */
export const DEMO_TIMEOUT_MS = 40 * 60_000;

/** How many demo sandboxes a slice gets: the first and one retry. */
export const DEMO_ATTEMPTS = 2;

type DemoDeps = Pick<Deps, 'jobs' | 'clock' | 'logger' | 'config'>;

const ACTIVE = new Set<string>(ACTIVE_RUN_STATUSES);

/** The demo sandbox's `create_sandbox` job key. */
export const demoJobKey = (runId: string, sliceId: string, attempt: number) =>
  `create_sandbox:${runId}:demo:${sliceId}:${attempt}`;

/**
 * Queues the slice's demo sandbox `generation` for `attempt` (1 or 2, kept as the row's
 * `restarts`: a demo started again after GitHub came back is attempt 1 on a newer generation).
 * Does nothing when that generation's sandbox already exists. The sandbox's deadline is set when
 * its row is made (`createSandbox`).
 */
export async function scheduleDemo(
  tx: Tx,
  deps: AdmissionDeps,
  runId: string,
  sliceId: string,
  { generation, attempt }: { generation: number; attempt: 1 | 2 },
): Promise<void> {
  const [have] = await tx
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, runId),
        eq(sandboxes.job, 'demo'),
        eq(sandboxes.sliceId, sliceId),
        eq(sandboxes.generation, generation),
      ),
    )
    .limit(1);
  if (have) return;
  await requestSandbox(
    tx,
    deps,
    'started',
    { runId, generation, job: 'demo', sliceId, restarts: attempt - 1 },
    { jobKey: demoJobKey(runId, sliceId, generation) },
  );
  deps.logger.info({ runId, sliceId, generation, attempt }, 'demo sandbox queued');
}

/** A demo sandbox's attempt (1 or 2): its `restarts` + 1. */
export const demoAttemptOf = (sandbox: Pick<SandboxRow, 'restarts'>): number =>
  sandbox.restarts + 1;

/**
 * GitHub access is revoked, so the slice's demo can't clone the repo: the demo waits for GitHub
 * like the slice's publish (a 401 holds, it doesn't cost the demo, R12). The slice's pending
 * repos become `waiting_for_github` and a `publish_slice` is queued, which finds the demo not in
 * and settles the run (`waiting_for_github` once nothing else is left). Reconnecting starts the
 * demo again from attempt 1 (`restartHeldDemo`, from `resumePublishingForRun`).
 */
async function holdDemoForGitHub(
  tx: Tx,
  deps: Pick<Deps, 'jobs' | 'clock' | 'logger'>,
  runId: string,
  slice: { id: string; seq: number },
): Promise<void> {
  await tx
    .update(sliceRepos)
    .set({ publishState: 'waiting_for_github', publishError: null })
    .where(and(eq(sliceRepos.sliceId, slice.id), eq(sliceRepos.publishState, 'pending')));
  await tx.update(runs).set({ githubBlockedAt: deps.clock.now() }).where(eq(runs.id, runId));
  await queuePublishSlice(tx, deps, runId, slice.seq, `publish_slice:${runId}:${slice.seq}:demo-held`);
  deps.logger.warn(
    { runId, sliceSeq: slice.seq },
    'GitHub access is revoked: the slice’s demo waits for GitHub',
  );
}

/**
 * GitHub is back (`resumePublishingForRun`): a passed slice whose demo waited for it gets a new
 * demo sandbox, attempt 1, on the next generation. Returns whether one was queued.
 */
export async function restartHeldDemo(
  tx: Tx,
  deps: AdmissionDeps,
  runId: string,
  sliceSeq: number,
): Promise<boolean> {
  const [slice] = await tx
    .select()
    .from(slices)
    .where(and(eq(slices.runId, runId), eq(slices.seq, sliceSeq)))
    .limit(1);
  if (!slice || slice.state !== 'passed' || slice.demo) return false;
  const [run] = await tx
    .select({ provider: runs.provider, accessMode: runs.accessMode })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!run || buildsInMainSandbox(run)) return false;
  const rows = await tx
    .select({ generation: sandboxes.generation })
    .from(sandboxes)
    .where(
      and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'demo'), eq(sandboxes.sliceId, slice.id)),
    );
  const generation = Math.max(0, ...rows.map((r) => r.generation)) + 1;
  await scheduleDemo(tx, deps, runId, slice.id, { generation, attempt: 1 });
  return true;
}

/**
 * The login relay is back (a Claude subscription run's main sandbox signed in again): each passed
 * slice still waiting for its demo (no demo, a slice repo `pending`, no live demo sandbox) gets a
 * new demo sandbox, attempt 1 (`restartHeldDemo`). Returns how many.
 */
export async function restartHeldDemos(
  tx: Tx,
  deps: AdmissionDeps,
  runId: string,
): Promise<number> {
  const waiting = await slicesWaitingForDemo(tx, runId);
  let n = 0;
  for (const slice of waiting) {
    if (await hasLiveDemoSandbox(tx, runId, slice.id)) continue;
    if (await restartHeldDemo(tx, deps, runId, slice.seq)) n++;
  }
  return n;
}

/** The passed slices of the run with no demo yet and a slice repo still `pending`. */
export async function slicesWaitingForDemo(
  tx: Tx,
  runId: string,
): Promise<{ id: string; seq: number; title: string }[]> {
  return tx
    .selectDistinct({ id: slices.id, seq: slices.seq, title: slices.title })
    .from(slices)
    .innerJoin(sliceRepos, eq(sliceRepos.sliceId, slices.id))
    .where(
      and(
        eq(slices.runId, runId),
        eq(slices.state, 'passed'),
        isNull(slices.demo),
        eq(sliceRepos.publishState, 'pending'),
      ),
    );
}

async function hasLiveDemoSandbox(tx: Tx, runId: string, sliceId: string): Promise<boolean> {
  const [live] = await tx
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, runId),
        eq(sandboxes.job, 'demo'),
        eq(sandboxes.sliceId, sliceId),
        inArray(sandboxes.status, ['creating', 'running', 'paused']),
        isNull(sandboxes.destroyedAt),
      ),
    )
    .limit(1);
  return !!live;
}

/**
 * What a passed slice with something to publish needs next: its demo (`scheduleDemo`), or, once it
 * has one (a slice sent again after its demo), its `publish_slice`. Does nothing for a slice that
 * isn't `passed` or has no slice repo `pending`.
 */
export async function demoOrPublish(
  tx: Tx,
  deps: DemoDeps,
  runId: string,
  sliceSeq: number,
): Promise<void> {
  const [slice] = await tx
    .select()
    .from(slices)
    .where(and(eq(slices.runId, runId), eq(slices.seq, sliceSeq)))
    .limit(1);
  if (!slice || slice.state !== 'passed') return;
  const [run] = await tx
    .select({
      provider: runs.provider,
      accessMode: runs.accessMode,
      cancelRequestedAt: runs.cancelRequestedAt,
      userId: runs.userId,
      githubBlockedAt: runs.githubBlockedAt,
      githubHoldReason: runs.githubHoldReason,
      githubHoldRepo: runs.githubHoldRepo,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  const [pending] = await tx
    .select({ id: sliceRepos.id })
    .from(sliceRepos)
    .where(and(eq(sliceRepos.sliceId, slice.id), eq(sliceRepos.publishState, 'pending')))
    .limit(1);
  if (!pending) return;
  if (slice.demo) {
    await queuePublishSlice(tx, deps, runId, sliceSeq);
    return;
  }
  // A cancelled run records no demo (R9): the slice publishes at once, with "No demo".
  if (run?.cancelRequestedAt) await publishWithoutDemo(tx, deps, runId, slice);
  // A Codex subscription run records it in its main sandbox, once the slice's build is over
  // (`nextMainSandboxStep`, after its `slice_finished`).
  else if (run && buildsInMainSandbox(run)) return;
  else if (run && (await githubWaitFor(tx, { id: runId, ...run })) && !(await hasDemoSandbox(tx, runId, slice.id)))
    await holdDemoForGitHub(tx, deps, runId, slice);
  else await scheduleDemo(tx, deps, runId, slice.id, { generation: 1, attempt: 1 });
}

async function hasDemoSandbox(tx: Tx, runId: string, sliceId: string): Promise<boolean> {
  const [have] = await tx
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'demo'), eq(sandboxes.sliceId, sliceId)))
    .limit(1);
  return !!have;
}

/** Why a slice of a cancelled run has no demo. */
export const CANCELLED_DEMO_DETAIL = 'The run was cancelled before the demo was recorded.';

/** Stores "No demo" (the run was cancelled) on the slice and queues its `publish_slice`, without a notification. */
async function publishWithoutDemo(
  tx: Tx,
  deps: Pick<Deps, 'jobs' | 'clock' | 'logger'>,
  runId: string,
  slice: { id: string; seq: number },
): Promise<void> {
  const demo = skippedDemo('agent_failed', CANCELLED_DEMO_DETAIL);
  await tx
    .update(slices)
    .set({ demo, demoGifToken: null, updatedAt: deps.clock.now() })
    .where(eq(slices.id, slice.id));
  await appendRunEvent(tx, {
    runId,
    type: 'slice.demo',
    data: { sliceSeq: slice.seq, status: demo.status, reason: demo.reason },
  });
  await queuePublishSlice(tx, deps, runId, slice.seq);
  deps.logger.info({ runId, sliceSeq: slice.seq }, 'the run was cancelled: the slice publishes without a demo');
}

/**
 * A cancel stops the demos (R9): every demo sandbox that hasn't reported is destroyed, and each
 * passed slice still waiting for its demo publishes without one ("No demo"), with no `demo_skipped`.
 */
export async function stopDemosForCancel(
  tx: Tx,
  deps: Pick<Deps, 'jobs' | 'clock' | 'logger'>,
  runId: string,
): Promise<void> {
  const live = await tx
    .select()
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, runId),
        eq(sandboxes.job, 'demo'),
        inArray(sandboxes.status, ['creating', 'running', 'paused']),
        isNull(sandboxes.destroyedAt),
      ),
    );
  for (const s of live) await destroySandboxRow(tx, deps, s, 'run_ended');
  const waiting = await tx
    .selectDistinct({ id: slices.id, seq: slices.seq })
    .from(slices)
    .innerJoin(sliceRepos, eq(sliceRepos.sliceId, slices.id))
    .where(
      and(
        eq(slices.runId, runId),
        eq(slices.state, 'passed'),
        isNull(slices.demo),
        eq(sliceRepos.publishState, 'pending'),
      ),
    );
  for (const slice of waiting) await publishWithoutDemo(tx, deps, runId, slice);
}

/** At least 128 bits (PRD run-demo, "Server"): 16 bytes are 22 base64url characters. */
const gifToken = () => randomBytes(16).toString('base64url');

/** A skipped demo with its reason and nothing else. */
export const skippedDemo = (reason: DemoReason, detail: string | null): DemoView => ({
  status: 'skipped',
  reason,
  detail,
  manifestKey: null,
  plan: null,
  videos: [],
  gifKey: null,
  api: [],
  cli: [],
  mocked: [],
  problems: [],
  demoFileSkipped: null,
});

export type DemoOutcome = 'published' | 'retried' | 'skipped' | 'held' | 'ignored';

/**
 * One demo attempt of a slice is over, with `view` (the demo sandbox's `demo_finished`, or a
 * skipped demo when the sandbox failed). Destroys the sandbox, then: a recorded demo is stored and
 * the slice's PRs open (`publish_slice`); a failed first attempt gets one new demo sandbox; a
 * failed last attempt (or nothing to show) stores "No demo: <reason>", opens the PRs and sends one
 * `demo_skipped`. Ignored (`ignored`) when the run isn't active, the slice isn't `passed`, its demo
 * is already in, or a newer demo sandbox of the slice exists.
 */
export async function demoAttemptOver(
  tx: Tx,
  deps: DemoDeps,
  sandbox: SandboxRow,
  view: DemoView,
): Promise<DemoOutcome> {
  if (sandbox.job !== 'demo' || !sandbox.sliceId) return 'ignored';
  const runId = sandbox.runId;
  // Its attempt was settled already (its demo came, or the watchdog failed it).
  if (sandbox.destroyedAt || sandbox.status === 'lost' || sandbox.status === 'destroyed') {
    deps.logger.warn(
      { runId, sandboxId: sandbox.id },
      'a demo attempt ended twice, ignored',
    );
    return 'ignored';
  }
  const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update');
  const [slice] = await tx
    .select()
    .from(slices)
    .where(eq(slices.id, sandbox.sliceId))
    .for('update');
  await destroySandboxRow(tx, deps, sandbox, 'demo_over');
  const [newer] = await tx
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, runId),
        eq(sandboxes.job, 'demo'),
        eq(sandboxes.sliceId, sandbox.sliceId),
        eq(sandboxes.generation, sandbox.generation + 1),
      ),
    )
    .limit(1);
  if (!run || !ACTIVE.has(run.status) || !slice || slice.state !== 'passed' || slice.demo || newer) {
    deps.logger.warn(
      { runId, sandboxId: sandbox.id, status: run?.status, slice: slice?.state ?? null },
      'a demo attempt ended for a slice that can’t take its demo, ignored',
    );
    return 'ignored';
  }

  const attempt = demoAttemptOf(sandbox);
  const failed = view.status !== 'recorded';
  // GitHub access was revoked or the repo lost (the demo couldn't clone): the demo waits for GitHub instead of
  // counting as failed.
  if (failed && view.reason !== 'nothing_to_show' && (await githubWaitFor(tx, run))) {
    await holdDemoForGitHub(tx, deps, runId, slice);
    return 'held';
  }
  // Nothing to show is the demo's answer, not a failure: a retry would say the same.
  if (failed && attempt < DEMO_ATTEMPTS && view.reason !== 'nothing_to_show') {
    await appendRunEvent(tx, {
      runId,
      type: 'slice.demo',
      data: { sliceSeq: slice.seq, status: 'retrying', reason: view.reason, attempt },
    });
    await scheduleDemo(tx, deps, runId, slice.id, {
      generation: sandbox.generation + 1,
      attempt: 2,
    });
    deps.logger.warn(
      { runId, sliceSeq: slice.seq, attempt, reason: view.reason, detail: view.detail },
      'the slice’s demo failed, retrying it in a new demo sandbox',
    );
    return 'retried';
  }

  return settleDemo(tx, deps, run, slice, view, attempt);
}

/**
 * A slice's last demo attempt is over (a demo sandbox's, or the main sandbox's in a Codex
 * subscription run): the demo, or "No demo: <reason>", is stored, the slice's PRs open
 * (`publish_slice`), and a failed one sends one `demo_skipped`.
 */
export async function settleDemo(
  tx: Tx,
  deps: DemoDeps,
  run: Pick<typeof runs.$inferSelect, 'id' | 'userId'>,
  slice: Pick<typeof slices.$inferSelect, 'id' | 'seq' | 'title'>,
  view: DemoView,
  attempt: number,
): Promise<'published' | 'skipped'> {
  const runId = run.id;
  const failed = view.status !== 'recorded';
  const demo: DemoView = { ...view, demoFileSkipped: null };
  await tx
    .update(slices)
    .set({
      demo,
      demoGifToken: demo.gifKey ? gifToken() : null,
      updatedAt: deps.clock.now(),
    })
    .where(eq(slices.id, slice.id));
  await appendRunEvent(tx, {
    runId,
    type: 'slice.demo',
    data: { sliceSeq: slice.seq, status: demo.status, reason: demo.reason },
  });
  await queuePublishSlice(tx, deps, runId, slice.seq);
  if (failed)
    await notify(tx, deps, {
      userId: run.userId,
      kind: 'demo_skipped',
      dedupeKey: `demo_skipped:${runId}:${slice.seq}`,
      text: `No demo for ${slice.title}: ${demoSkipReason(demo)}`,
      href: `/runs/${toApiId('run', runId)}#demo`,
      runId,
    });
  deps.logger.info(
    { runId, sliceSeq: slice.seq, attempt, status: demo.status, reason: demo.reason },
    'the slice’s demo is in, publishing the slice',
  );
  return failed ? 'skipped' : 'published';
}

/** Why a demo sandbox that failed (the watchdog, its runner's error) has no demo. */
export function failedDemoView(check: string): DemoView {
  return check === 'step_deadline'
    ? skippedDemo('timeout', `The demo took longer than ${DEMO_TIMEOUT_MS / 60_000} minutes.`)
    : skippedDemo('agent_failed', 'The demo’s sandbox stopped before the demo was recorded.');
}
