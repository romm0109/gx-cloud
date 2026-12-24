import {
  runs,
  sliceRepos,
  slices,
  withTx,
  type Tx,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import type { JobHandler } from '../../worker/jobs.js';
import { handleGitHubRevoked } from '../github/revocation.js';
import { hasRepoAccess } from '../github/service.js';
import { dropOldCommands, shutDownSandboxes } from '../runs/commands.js';
import { closeNotifications, notify } from '../notifications/service.js';
import { appendProgress, destroyRunSandbox } from '../runs/service.js';
import { moveRun } from '../runs/state.js';
import { restartHeldDemo } from '../sandboxes/demo-jobs.js';
import { heldSlices, restartHeldSlices } from '../sandboxes/github-wait.js';
import { needsLoginRelay, restartLoginRelay } from '../sandboxes/relay-restart.js';
import { scheduleSlices, slicesLeft } from '../sandboxes/slice-jobs.js';
import { buildsInSliceSandboxes } from '../sandboxes/slice-mode.js';
import { queuePublishSlice, settlePublishedRun } from './slice-publish.js';

/**
 * The GitHub hold (run-retry PRD §7.10): a GitHub 401 while publishing never ends a run. A run
 * whose work is over waits in `waiting_for_github` (no sandbox, no run slot, no compute) for
 * `GITHUB_HOLD_MS`; reconnecting GitHub (`resume_publishing`) publishes what waits. Past the
 * hold the run ends `partial` / `github_revoked` (`deadlines/github-hold.ts`), and reconnecting
 * still publishes until the purge.
 */

export const GITHUB_HOLD_MS = 7 * 24 * 3600_000;
export const GITHUB_HOLD_PROGRESS =
  'GitHub access was revoked. Reconnect GitHub and the pull requests will open.';
export const GITHUB_HOLD_ENDED_DETAIL =
  "GitHub access wasn't reconnected within 7 days.";
/** The `github_needed` notification (and its reminders) of a run waiting for GitHub. */
export const GITHUB_NEEDED_TEXT = 'Reconnect GitHub to get your pull requests';
export const GITHUB_NEEDED_HREF = '/settings#github';

/** A `repo_access_lost` hold's progress line, `github_needed` and reminders (R4.5). */
export const repoAccessLostText = (repo: string): string =>
  `We lost access to ${repo}. Restore access within 7 days to get your PRs.`;

type RunRow = typeof runs.$inferSelect;

/** What a held run tells the user: lost access to a repo (`repo_access_lost`) links to the run, else to Settings. */
export function githubNeededNotice(
  run: Pick<RunRow, 'id' | 'githubHoldReason' | 'githubHoldRepo'>,
): { text: string; href: string } {
  if (run.githubHoldReason === 'repo_access_lost')
    return {
      text: repoAccessLostText(run.githubHoldRepo ?? 'the repo'),
      href: `/runs/${toApiId('run', run.id)}`,
    };
  return { text: GITHUB_NEEDED_TEXT, href: GITHUB_NEEDED_HREF };
}

/** Whether the run's work is over and its PRs wait for GitHub: held, or ended on the hold. */
const waitsToPublish = (run: RunRow): boolean =>
  run.status === 'waiting_for_github';

/**
 * Nothing is left to build and every remaining publish waits for GitHub (a 401 or a lost repo,
 * `settlePublishedRun`): on a 401 the connection shows `revoked` (not on `repo_access_lost`: the
 * connection is fine, the repo is gone or can't be pushed to), the user gets one `github_needed`, the run
 * moves to `waiting_for_github` for `GITHUB_HOLD_MS` (the slice repos keep `waiting_for_github`),
 * and its sandbox is shut down. Nothing is thrown: the job ends without a retry.
 */
export async function holdRunForGitHub(
  tx: Tx,
  deps: Pick<Deps, 'jobs' | 'clock' | 'logger' | 'config'>,
  run: Pick<RunRow, 'id' | 'userId'>,
): Promise<boolean> {
  const now = deps.clock.now();
  // Run lock first (lock order run → sandbox → questions).
  const [locked] = await tx
    .select({
      status: runs.status,
      githubHoldReason: runs.githubHoldReason,
      githubHoldRepo: runs.githubHoldRepo,
    })
    .from(runs)
    .where(eq(runs.id, run.id))
    .for('update');
  if (!locked) return false;
  const lost =
    locked.githubHoldReason === 'repo_access_lost'
      ? { repo: locked.githubHoldRepo ?? 'the repo' }
      : undefined;
  // Already waiting or ended: a concurrent job or cancel got there first, nothing to hold.
  if (waitsToPublish({ status: locked.status } as RunRow)) return false;
  if (['done', 'partial', 'cancelled', 'failed'].includes(locked.status))
    return false;
  if (locked.status !== 'opening_prs') {
    // Other slices still build: the run keeps its status, the unpublished slices wait on
    // GitHub (`publish_state`) and `resumePublishingForRun` queues them after a reconnect.
    if (!lost) await handleGitHubRevoked(tx, deps, run.userId, { notify: false });
    await tx
      .update(runs)
      .set({ githubBlockedAt: now })
      .where(eq(runs.id, run.id));
    const sliceIds = (
      await tx.select({ id: slices.id }).from(slices).where(eq(slices.runId, run.id))
    ).map((s) => s.id);
    if (sliceIds.length > 0)
      await tx
        .update(sliceRepos)
        .set({ publishState: 'waiting_for_github', publishError: null })
        .where(
          and(
            inArray(sliceRepos.sliceId, sliceIds),
            inArray(sliceRepos.publishState, ['pending', 'retrying', 'failed']),
          ),
        );
    return true;
  }
  if (lost) {
    await enterGitHubHold(tx, deps, run, repoAccessLostText(lost.repo), lost);
    return true;
  }
  await handleGitHubRevoked(tx, deps, run.userId, { notify: false });
  await enterGitHubHold(tx, deps, run, GITHUB_HOLD_PROGRESS);
  return true;
}

/**
 * Moves the run (`opening_prs`, or `running` with only slices that wait for GitHub left) to
 * `waiting_for_github` for `GITHUB_HOLD_MS`: one `github_needed`, and its sandboxes go (the main
 * one too, with a Claude subscription run's login relay: reconnecting starts it again). The hold
 * reason is `repo_access_lost` with `lost` (R4.5), else `github_revoked`.
 */
export async function enterGitHubHold(
  tx: Tx,
  deps: Pick<Deps, 'jobs' | 'clock' | 'logger' | 'config'>,
  run: Pick<RunRow, 'id' | 'userId'>,
  progressText: string,
  lost?: { repo: string },
): Promise<void> {
  const now = deps.clock.now();
  const hold = {
    githubHoldReason: lost ? ('repo_access_lost' as const) : ('github_revoked' as const),
    githubHoldRepo: lost?.repo ?? null,
  };
  await moveRun(
    tx,
    run.id,
    'waiting_for_github',
    {
      githubBlockedAt: now,
      githubHoldUntil: new Date(now.getTime() + GITHUB_HOLD_MS),
      ...hold,
    },
    { logger: deps.logger, now },
  );
  await appendProgress(tx, run.id, progressText);
  // One `github_needed` per held run; the reminders come on days 1, 3 and 6 (`deadlines/github-hold.ts`).
  await notify(tx, deps, {
    userId: run.userId,
    kind: 'github_needed',
    dedupeKey: `github_needed:${run.id}`,
    ...githubNeededNotice({ id: run.id, ...hold }),
    runId: run.id,
  });
  // The runner sent `finished` and waits for the end: it stops, and the sandbox goes as for an ended run.
  await shutDownSandboxes(tx, run.id);
  await destroyRunSandbox(tx, deps, run.id);
  deps.logger.info({ runId: run.id }, 'the run waits for GitHub');
}

/**
 * GitHub is back: everything the run couldn't do for lack of GitHub access goes on. Clears
 * `github_blocked_at`, makes each `waiting_for_github`/`failed` slice repo `pending` again and
 * queues its `publish_slice` (run-retry PRD §7.8), or its demo first when the demo waited too. The
 * slices that waited for GitHub build again (`restartHeldSlices`). A run whose work is over
 * (`waiting_for_github`) moves back to `opening_prs`, or to `running` when slices are left to
 * build; its last `publish_slice` ends it (`settlePublishedRun`). A Claude subscription run that
 * waited has no login relay any more: when a slice or a demo needs Claude, its main sandbox starts
 * again first (`restartLoginRelay`), and those start once the user signed in. Returns whether
 * there was anything to do.
 */
export async function resumePublishingForRun(
  tx: Tx,
  deps: Deps,
  runId: string,
): Promise<boolean> {
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for('update');
  if (!run || run.purgedAt) return false;
  const now = deps.clock.now();
  const waiting = await tx
    .select({ id: sliceRepos.id, seq: slices.seq })
    .from(sliceRepos)
    .innerJoin(slices, eq(slices.id, sliceRepos.sliceId))
    .where(
      and(
        eq(slices.runId, runId),
        inArray(sliceRepos.publishState, ['waiting_for_github', 'failed']),
      ),
    );
  const held = await heldSlices(tx, runId);
  const over = waitsToPublish(run);
  if (run.githubBlockedAt !== null || run.githubHoldReason !== null || run.githubHoldRepo !== null)
    await tx
      .update(runs)
      .set({ githubBlockedAt: null, githubHoldReason: null, githubHoldRepo: null })
      .where(eq(runs.id, runId));
  if (!over && waiting.length === 0 && held.length === 0) return false;

  if (over) await dropOldCommands(tx, runId, now);

  // Slices to build: held ones, or pending ones that couldn't start while GitHub was revoked.
  const building = held.length > 0 || (over && (await slicesLeft(tx, runId)));
  const seqs = [...new Set(waiting.map((w) => w.seq))];
  const demoSeqs = await demosToRecord(tx, run, seqs);
  // The run's sandboxes went with the hold: its login relay too.
  const relay =
    over && needsLoginRelay(run) && (building || demoSeqs.length > 0)
      ? await restartLoginRelay(tx, deps, runId, building ? 'running' : 'opening_prs')
      : false;

  // Pending again, so the run's end (`settlePublishedRun`) waits for them.
  if (waiting.length > 0)
    await tx
      .update(sliceRepos)
      .set({ publishState: 'pending', publishError: null, publishFailingSince: null, publishRetries: 0 })
      .where(inArray(sliceRepos.id, waiting.map((w) => w.id)));
  for (const sliceSeq of seqs) {
    // Its demo needs Claude: it starts once the user signed in again (`afterRelaySignedIn`).
    if (relay && demoSeqs.includes(sliceSeq)) continue;
    // A passed slice whose demo waited for GitHub records it first (its `publish_slice` follows).
    if (await restartHeldDemo(tx, deps, runId, sliceSeq)) continue;
    await queuePublishSlice(
      tx,
      deps,
      runId,
      sliceSeq,
      `publish_slice:${runId}:${sliceSeq}:${now.getTime()}`,
    );
  }

  if (over) {
    // Its GitHub reminders close with the reconnect (`github_needed` closes in `finishConnect`);
    // a lost repo's `github_needed` is the run's own, it closes here.
    await closeNotifications(tx, {
      userId: run.userId,
      kinds: run.githubHoldReason === 'repo_access_lost' ? ['reminder', 'github_needed'] : ['reminder'],
      runId,
      now,
    });
    if (relay) {
      /* `recovering` until signed in */
    } else if (building) {
      await moveRun(tx, runId, 'running', { githubHoldUntil: null }, { logger: deps.logger, now });
      await restartHeldSlices(tx, deps, runId);
      await scheduleSlices(tx, deps, runId);
    } else {
      await moveRun(
        tx,
        runId,
        'opening_prs',
        { githubHoldUntil: null },
        { logger: deps.logger, now },
      );
      // Nothing to publish again: the run ends now.
      if (waiting.length === 0) await settlePublishedRun(tx, deps, runId);
    }
  } else if (held.length > 0) {
    // Other slices still build (and the login relay is up): the held ones join them.
    await restartHeldSlices(tx, deps, runId);
    await scheduleSlices(tx, deps, runId);
  }
  deps.logger.info(
    { runId, over, slices: waiting.length, held: held.length, relay },
    'going on after GitHub came back',
  );
  return true;
}

/** The slices among `seqs` whose demo is still to record (passed, no demo) in a demo sandbox. */
async function demosToRecord(
  tx: Tx,
  run: Pick<RunRow, 'id' | 'provider' | 'accessMode'>,
  seqs: number[],
): Promise<number[]> {
  if (seqs.length === 0 || !buildsInSliceSandboxes(run)) return [];
  const rows = await tx
    .select({ seq: slices.seq })
    .from(slices)
    .where(
      and(
        eq(slices.runId, run.id),
        inArray(slices.seq, seqs),
        eq(slices.state, 'passed'),
        isNull(slices.demo),
      ),
    );
  return rows.map((r) => r.seq);
}

export interface ResumePublishingPayload {
  userId: string;
}

/**
 * `resume_publishing` (queued when GitHub is connected again): every run of the user that waits
 * on GitHub publishes again (`resumePublishingForRun`). A run held because we lost access to a
 * repo (`repo_access_lost`) only once that access is back: reconnecting doesn't give it back.
 */
export const resumePublishingJob: JobHandler<ResumePublishingPayload> = async (
  { userId },
  deps,
) => {
  const rows = await deps.db
    .select({ id: runs.id, reason: runs.githubHoldReason, repo: runs.githubHoldRepo })
    .from(runs)
    .where(
      and(
        eq(runs.userId, userId),
        or(
          isNotNull(runs.githubBlockedAt),
          eq(runs.status, 'waiting_for_github'),
        ),
      ),
    );
  let resumed = 0;
  for (const { id, reason, repo } of rows) {
    if (reason === 'repo_access_lost') {
      const back = await hasRepoAccess(deps, userId, repo ?? '').catch(() => false);
      if (!back) continue;
    }
    if (await withTx(deps.db, (tx) => resumePublishingForRun(tx, deps, id)))
      resumed++;
  }
  deps.logger.info({ userId, runs: resumed }, 'resume_publishing');
};
