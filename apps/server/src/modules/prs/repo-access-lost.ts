import { runs, type Tx } from '@graph-execution-cloud/db';
import { eq, sql } from 'drizzle-orm';
import { githubRevokedFor } from '../github/revocation.js';

/**
 * Recording that we lost access to one of a run's repos (R4.5), wherever it shows: the egress git
 * proxy (a clone gets a 404 or 403) and publishing (`blockSlice`). The run's GitHub access is
 * blocked from now on (`github_blocked_at`, kept when already set) with the hold reason
 * `repo_access_lost` and the repo, so **Try again** and the hourly `check_repo_access` find it.
 * A run already blocked because the connection was revoked keeps `github_revoked`: reconnecting
 * comes first, and a repo still lost after it holds the run again.
 */
export async function markRepoAccessLost(
  tx: Tx,
  runId: string,
  repo: string,
  now: Date,
): Promise<void> {
  const revoked = sql`(${runs.githubBlockedAt} is not null and ${runs.githubHoldReason} = 'github_revoked')`;
  await tx
    .update(runs)
    .set({
      githubBlockedAt: sql`coalesce(${runs.githubBlockedAt}, ${now.toISOString()}::timestamptz)`,
      githubHoldReason: sql`case when ${revoked} then ${runs.githubHoldReason} else 'repo_access_lost' end`,
      githubHoldRepo: sql`case when ${revoked} then ${runs.githubHoldRepo} else ${repo}::text end`,
    })
    .where(eq(runs.id, runId));
}

/**
 * Whether we lost access to one of the run's repos and it isn't back yet: no sandbox can clone
 * the repo, so a slice waits instead of being replaced (`holdSliceForGitHub`).
 */
export const repoAccessLostFor = (
  run: Pick<typeof runs.$inferSelect, 'githubBlockedAt' | 'githubHoldReason'>,
): boolean => run.githubBlockedAt !== null && run.githubHoldReason === 'repo_access_lost';

type HoldRun = Pick<
  typeof runs.$inferSelect,
  'id' | 'userId' | 'githubBlockedAt' | 'githubHoldReason' | 'githubHoldRepo'
>;

/** Why no sandbox of the run can download its repos: the connection is revoked, or a repo is lost. */
export async function githubWaitFor(
  tx: Tx,
  run: HoldRun,
): Promise<{ lost?: { repo: string } } | null> {
  if (await githubRevokedFor(tx, run.userId)) return {};
  if (repoAccessLostFor(run)) return { lost: { repo: run.githubHoldRepo ?? 'the repo' } };
  return null;
}
