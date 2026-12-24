import type { DemoJobConfig } from '@graph-execution-cloud/contracts';
import { sliceRepos, slices, tasks } from '@graph-execution-cloud/db';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Deps } from '../deps.js';
import { DEMO_TIMEOUT_MS } from '../modules/sandboxes/demo-jobs.js';
import type { RunRow, SandboxRow } from '../modules/sandboxes/service.js';

/** One hour, for a code bundle download URL. */
const BUNDLE_URL_TTL_SECONDS = 3600;

/**
 * What a demo sandbox records (R13), for its hello config: the passed slice, its part of the PRD,
 * its tasks, and per repo it changed the download URL of its code bundle, with the bundle of the
 * nearest ancestor that changed that repo (the demo's changes count from there). The saved setup
 * commands come with each repo's config. Returns undefined when the sandbox has no slice or the
 * slice is gone.
 */
export async function buildDemoConfig(
  deps: Pick<Deps, 'db' | 'store'>,
  run: RunRow,
  sandbox: SandboxRow,
): Promise<DemoJobConfig | undefined> {
  if (!sandbox.sliceId) return undefined;
  const sliceRows = await deps.db
    .select()
    .from(slices)
    .where(eq(slices.runId, run.id))
    .orderBy(asc(slices.seq));
  const byId = new Map(sliceRows.map((s) => [s.id, s]));
  const slice = byId.get(sandbox.sliceId);
  if (!slice) return undefined;
  const repoRows = await deps.db
    .select({
      sliceId: sliceRepos.sliceId,
      runRepoId: sliceRepos.runRepoId,
      bundleKey: sliceRepos.bundleKey,
    })
    .from(sliceRepos)
    .where(
      inArray(
        sliceRepos.sliceId,
        sliceRows.map((s) => s.id),
      ),
    );
  const ancestors: (typeof slice)[] = [];
  for (
    let at = slice.parentSliceId ? byId.get(slice.parentSliceId) : undefined;
    at && !ancestors.includes(at);
    at = at.parentSliceId ? byId.get(at.parentSliceId) : undefined
  )
    ancestors.push(at);

  const url = (key: string) => deps.store.presignGet(key, BUNDLE_URL_TTL_SECONDS);
  const repos: DemoJobConfig['repos'] = [];
  for (const own of repoRows.filter((r) => r.sliceId === slice.id && r.bundleKey)) {
    const parent = ancestors
      .map((a) =>
        repoRows.find((r) => r.sliceId === a.id && r.runRepoId === own.runRepoId && r.bundleKey),
      )
      .find(Boolean);
    const parentSeq = parent ? byId.get(parent.sliceId)!.seq : null;
    repos.push({
      runRepoId: own.runRepoId,
      url: await url(own.bundleKey!),
      ...(parent && parentSeq !== null
        ? { parent: { sliceSeq: parentSeq, url: await url(parent.bundleKey!) } }
        : {}),
    });
  }

  const taskRows = await deps.db
    .select()
    .from(tasks)
    .where(and(eq(tasks.runId, run.id), eq(tasks.sliceId, slice.id)))
    .orderBy(asc(tasks.seq));
  return {
    seq: slice.seq,
    sliceCount: sliceRows.length,
    title: slice.title,
    summary: slice.summary,
    ...(slice.prdExcerpt ? { prdExcerpt: slice.prdExcerpt } : {}),
    repos,
    tasks: taskRows
      .filter((t) => t.state !== 'dropped')
      .map((t) => ({
        engineTaskId: t.engineTaskId,
        runRepoId: t.runRepoId,
        title: t.title,
        spec: t.spec,
        dependsOn: [],
        sliceSeq: slice.seq,
        num: t.seq,
        summary: t.summary,
      })),
    budgetMs: DEMO_TIMEOUT_MS,
  };
}
