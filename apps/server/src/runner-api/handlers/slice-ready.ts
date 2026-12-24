import { sliceRepos, slices } from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { demoOrPublish } from '../../modules/sandboxes/demo-jobs.js';
import type { EventHandler } from './index.js';
import { recordSliceFiles } from './metrics.js';

/**
 * A passed slice's branches are bundled (run-retry PRD §7.8): each repo's result goes on the
 * slice's `slice_repos` row (`bundle_key`, `final_base_sha`,
 * `setup_file_added`), `publish_state` is `pending` (null when the slice changed nothing there).
 * Its PRs open once its demo is in (R13): the demo sandbox is created when the slice passes
 * (`slice_state`), or here when the slice passed already (a slice sent again; one whose demo is
 * in goes straight to `publish_slice`), all while the run builds.
 * The same event again (same bundle) changes nothing, and neither does a slice repo sent again
 * (a retry after the end, a recovery) whose PR is open with the same branch head (the bundles'
 * heads) on the same base. An unknown slice or repo is logged and skipped.
 */
export const sliceReady: EventHandler<'slice_ready'> = async (ctx, event) => {
  const { tx, deps } = ctx;
  // What each repo's branch changed (run metrics), whatever happens below.
  await recordSliceFiles(ctx, event.repos);
  const runId = ctx.run.id;
  const [slice] = await tx
    .select({ id: slices.id, parentSliceId: slices.parentSliceId })
    .from(slices)
    .where(and(eq(slices.runId, runId), eq(slices.seq, event.sliceSeq)))
    .limit(1);
  if (!slice) {
    deps.logger.warn(
      { runId, sliceSeq: event.sliceSeq },
      "slice_ready for a slice the run doesn't have, skipped",
    );
    return;
  }
  const rows = await tx
    .select()
    .from(sliceRepos)
    .where(eq(sliceRepos.sliceId, slice.id));
  let queue = false;
  for (const r of event.repos) {
    const row = rows.find((x) => x.runRepoId === r.runRepoId);
    if (!row) {
      deps.logger.warn(
        { runId, sliceSeq: event.sliceSeq, runRepoId: r.runRepoId },
        "slice_ready for a repo the slice doesn't have, skipped",
      );
      continue;
    }
    const publishState = r.bundleKey ? 'pending' : null;
    if (
      row.bundleKey === r.bundleKey &&
      (r.bundleKey === null || row.publishState !== null)
    )
      continue;
    if (await samePublished(deps, row, r)) {
      deps.logger.info(
        { runId, sliceSeq: event.sliceSeq, runRepoId: r.runRepoId },
        'slice_ready for a slice repo published with the same content, skipped',
      );
      continue;
    }
    await tx
      .update(sliceRepos)
      .set({
        bundleKey: r.bundleKey,
        finalBaseSha: r.finalBaseSha ?? null,
        setupFileAdded: r.setupFileAdded,
        ...(r.testCases ? { testCases: r.testCases } : {}),
        publishState,
        publishError: null,
      })
      .where(eq(sliceRepos.id, row.id));
    if (publishState) queue = true;
  }
  if (queue) await demoOrPublish(tx, deps, runId, event.sliceSeq);
  deps.logger.info(
    { runId, sliceSeq: event.sliceSeq, repos: event.repos.length, queued: queue },
    'slice ready',
  );
};

/** The branch head a git bundle holds (its first `<sha> refs/heads/…` line), or null. */
export function bundleHead(bundle: Buffer): string | null {
  const header = bundle.subarray(0, Math.min(bundle.length, 64 * 1024)).toString('latin1');
  for (const line of header.split('\n').slice(1)) {
    if (line === '') break;
    const m = /^([0-9a-f]{40}|[0-9a-f]{64}) refs\/heads\//.exec(line);
    if (m) return m[1]!;
  }
  return null;
}

/**
 * Whether the slice repo is published (pushed, with a PR) from a bundle with the same branch head
 * and base as the one sent now: publishing it again would change nothing.
 */
async function samePublished(
  deps: Pick<Deps, 'store'>,
  row: typeof sliceRepos.$inferSelect,
  r: { bundleKey: string | null; finalBaseSha?: string | undefined },
): Promise<boolean> {
  if (
    row.publishState !== 'published' ||
    // A draft (a cancelled run's unfinished slice) becomes ready once its slice passed (R9).
    row.prState === 'draft' ||
    !row.pushedSha ||
    row.prNumber === null ||
    !row.bundleKey ||
    !r.bundleKey ||
    (row.finalBaseSha ?? null) !== (r.finalBaseSha ?? null)
  )
    return false;
  try {
    const [before, now] = await Promise.all([
      deps.store.get(row.bundleKey),
      deps.store.get(r.bundleKey),
    ]);
    if (!before || !now) return false;
    const head = bundleHead(now);
    return head !== null && head === bundleHead(before);
  } catch {
    return false;
  }
}
