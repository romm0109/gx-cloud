import {
  runs,
  sandboxes,
  sliceRepos,
  slices,
  tasks,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { appendRunEvent } from '../events/service.js';
import { handleGitHubRevoked } from '../github/revocation.js';
import { enterGitHubHold, repoAccessLostText } from '../prs/github-hold.js';
import { githubWaitFor, markRepoAccessLost } from '../prs/repo-access-lost.js';
import { syncSliceCounting } from '../runs/compute.js';
import { appendProgress } from '../runs/service.js';
import { liveSliceSandboxes } from './slice-jobs.js';
import { buildsInSliceSandboxes } from './slice-mode.js';
import { requestSandbox, type AdmissionDeps } from './admission.js';

/**
 * A slice that waits for GitHub (run-retry PRD §7.10, for the build): its sandbox couldn't
 * download the repo because GitHub refused the user's token. That's not a problem on our side, so
 * the slice isn't replaced and no recovery is counted: it stays `recovering` with
 * `github_held_at` set, without a sandbox. Once nothing else builds, the run waits for GitHub
 * (`waiting_for_github`, the same 7-day hold as publishing). Reconnecting starts the held slices
 * again from their checkpoints (`restartHeldSlices`, from `resumePublishingForRun`).
 *
 * The same when we lost access to one of the run's repos (R4.5): the egress got a 404 or 403 for
 * it and blocked the run as `repo_access_lost` (`markRepoAccessLost`). The connection isn't
 * touched; **Try again** or the hourly `check_repo_access` start the held slices once the access
 * is back.
 */

type HoldDeps = Pick<Deps, 'jobs' | 'clock' | 'logger' | 'config'>;

const IN_PROGRESS = ['running', 'validating', 'merging'] as const;
const OPEN = ['pending', 'running', 'testing', 'recovering'] as const;

export const GITHUB_BUILD_HOLD_PROGRESS =
  'GitHub access was revoked, so the build can’t download the repo. Reconnect GitHub and it goes on.';

export const sliceWaitsForGitHub = (seq: number, plain: boolean) =>
  plain
    ? 'The build waits for GitHub: reconnect GitHub to go on'
    : `Slice ${seq} waits for GitHub: reconnect GitHub to go on`;

/** A slice that waits because we lost access to `repo` (R4.5). */
export const sliceWaitsForRepo = (seq: number, plain: boolean, repo: string) =>
  plain
    ? `The build waits for access to ${repo}: restore it to go on`
    : `Slice ${seq} waits for access to ${repo}: restore it to go on`;


/**
 * The slice's sandbox is gone (already marked `lost`) and GitHub access is revoked: the slice waits
 * for GitHub instead of getting a replacement. Its in-progress tasks start over on the restart.
 */
export async function holdSliceForGitHub(
  tx: Tx,
  deps: HoldDeps,
  run: Pick<typeof runs.$inferSelect, 'id' | 'userId'>,
  slice: Pick<typeof slices.$inferSelect, 'id' | 'seq' | 'state'>,
  /** We lost access to this repo (R4.5): the connection is fine, it stays as it is. */
  lost?: { repo: string },
): Promise<void> {
  const now = deps.clock.now();
  if (!lost) await handleGitHubRevoked(tx, deps, run.userId, { notify: false });
  await tx
    .update(tasks)
    .set({
      state: 'not_started',
      attempt: sql`${tasks.attempt} + 1`,
      activity: null,
      startedAt: null,
      longWarnedAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(tasks.runId, run.id),
        eq(tasks.sliceId, slice.id),
        inArray(tasks.state, [...IN_PROGRESS]),
      ),
    );
  await tx
    .update(slices)
    .set({ state: 'recovering', githubHeldAt: now, updatedAt: now })
    .where(eq(slices.id, slice.id));
  if (slice.state !== 'recovering')
    await appendRunEvent(tx, {
      runId: run.id,
      type: 'slice.state',
      data: {
        sliceSeq: slice.seq,
        from: slice.state,
        to: 'recovering',
        reason: lost ? 'repo_access_lost' : 'github_revoked',
      },
    });
  if (lost) await markRepoAccessLost(tx, run.id, lost.repo, now);
  else await tx.update(runs).set({ githubBlockedAt: now }).where(eq(runs.id, run.id));
  const [{ n } = { n: 0 }] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(slices)
    .where(eq(slices.runId, run.id));
  await appendProgress(
    tx,
    run.id,
    lost ? sliceWaitsForRepo(slice.seq, n === 1, lost.repo) : sliceWaitsForGitHub(slice.seq, n === 1),
  );
  await syncSliceCounting(tx, run.id, now);
  deps.logger.warn(
    { runId: run.id, sliceSeq: slice.seq, repo: lost?.repo },
    lost
      ? 'lost access to the repo: the slice waits for it'
      : 'GitHub access is revoked: the slice waits for GitHub',
  );
}

/**
 * Nothing builds any more and every slice left waits for GitHub (held, or pending and unable to
 * start while GitHub is revoked or a repo is lost): the run waits for GitHub (`enterGitHubHold`). Its slice repos
 * still to publish wait too, so reconnecting publishes them. Returns whether the run was held.
 */
export async function holdBuildForGitHub(
  tx: Tx,
  deps: HoldDeps,
  runId: string,
): Promise<boolean> {
  const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update');
  if (!run || run.status !== 'running' || !buildsInSliceSandboxes(run)) return false;
  const wait = await githubWaitFor(tx, run);
  if (!wait) return false;
  if ((await liveSliceSandboxes(tx, runId)).length > 0) return false;
  const open = await tx
    .select({ state: slices.state, githubHeldAt: slices.githubHeldAt })
    .from(slices)
    .where(and(eq(slices.runId, runId), inArray(slices.state, [...OPEN])));
  if (open.length === 0) return false;
  if (!open.every((s) => s.githubHeldAt !== null || s.state === 'pending')) return false;

  const sliceIds = (
    await tx.select({ id: slices.id }).from(slices).where(eq(slices.runId, runId))
  ).map((s) => s.id);
  await tx
    .update(sliceRepos)
    .set({ publishState: 'waiting_for_github', publishError: null })
    .where(
      and(
        inArray(sliceRepos.sliceId, sliceIds),
        inArray(sliceRepos.publishState, ['pending', 'retrying', 'failed']),
      ),
    );
  if (wait.lost)
    await enterGitHubHold(tx, deps, run, repoAccessLostText(wait.lost.repo), wait.lost);
  else await enterGitHubHold(tx, deps, run, GITHUB_BUILD_HOLD_PROGRESS);
  return true;
}

/** The run's slices that wait for GitHub. */
export async function heldSlices(
  tx: Tx,
  runId: string,
): Promise<(typeof slices.$inferSelect)[]> {
  return tx
    .select()
    .from(slices)
    .where(and(eq(slices.runId, runId), isNotNull(slices.githubHeldAt)));
}

/**
 * GitHub is back: each held slice gets a new sandbox, the next generation, which restores the
 * slice's checkpoint. The wait isn't a recovery: the restart count stays. Returns how many.
 */
export async function restartHeldSlices(
  tx: Tx,
  deps: AdmissionDeps,
  runId: string,
): Promise<number> {
  const held = await heldSlices(tx, runId);
  const now = deps.clock.now();
  for (const slice of held) {
    await tx
      .update(slices)
      .set({ githubHeldAt: null, updatedAt: now })
      .where(eq(slices.id, slice.id));
    if (slice.state !== 'recovering') continue;
    const [live] = await tx
      .select({ id: sandboxes.id })
      .from(sandboxes)
      .where(
        and(
          eq(sandboxes.sliceId, slice.id),
          eq(sandboxes.job, 'slice'),
          inArray(sandboxes.status, ['creating', 'running', 'paused']),
          isNull(sandboxes.destroyedAt),
        ),
      )
      .limit(1);
    if (live) continue;
    const [last] = await tx
      .select({ generation: sandboxes.generation })
      .from(sandboxes)
      .where(and(eq(sandboxes.sliceId, slice.id), eq(sandboxes.job, 'slice')))
      .orderBy(desc(sandboxes.generation))
      .limit(1);
    const generation = (last?.generation ?? 0) + 1;
    await requestSandbox(
      tx,
      deps,
      'started',
      { runId, generation, job: 'slice', sliceId: slice.id, keepRestarts: true },
      { jobKey: `create_sandbox:${runId}:slice:${slice.id}:${generation}` },
    );
    deps.logger.info({ runId, sliceSeq: slice.seq, generation }, 'GitHub is back: the slice builds again');
  }
  return held.length;
}
