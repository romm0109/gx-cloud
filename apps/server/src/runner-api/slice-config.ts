import {
  PlannedTestCaseConfig,
  type SliceJobConfig,
} from '@graph-execution-cloud/contracts';
import {
  sliceRepos,
  slices,
  taskDeps,
  tasks,
} from '@graph-execution-cloud/db';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Deps } from '../deps.js';
import type { RunRow, SandboxRow } from '../modules/sandboxes/service.js';

/** One hour, for a parent's code bundle download URL. */
const BUNDLE_URL_TTL_SECONDS = 3600;

/**
 * What a slice sandbox builds (R4), for its hello config: the slice, its tasks, its part of the
 * PRD, its test cases (own and ancestors') and the base per repo: the code bundle of the nearest
 * ancestor that changed the repo, else the run's base SHA (no entry in `bases`). Returns undefined
 * when the sandbox has no slice or the slice is gone.
 */
export async function buildSliceConfig(
  deps: Pick<Deps, 'db' | 'store'>,
  run: RunRow,
  sandbox: SandboxRow,
): Promise<SliceJobConfig | undefined> {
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
    .select({ id: sliceRepos.sliceId, runRepoId: sliceRepos.runRepoId, bundleKey: sliceRepos.bundleKey })
    .from(sliceRepos)
    .where(
      inArray(
        sliceRepos.sliceId,
        sliceRows.map((s) => s.id),
      ),
    );
  const reposOf = (sliceId: string) =>
    repoRows.filter((r) => r.id === sliceId).map((r) => r.runRepoId);

  // Ancestors, nearest first.
  const ancestors: (typeof slice)[] = [];
  for (
    let at = slice.parentSliceId ? byId.get(slice.parentSliceId) : undefined;
    at && !ancestors.includes(at);
    at = at.parentSliceId ? byId.get(at.parentSliceId) : undefined
  )
    ancestors.push(at);

  // Per repo, the nearest ancestor with a bundle there is the base.
  const bases: SliceJobConfig['bases'] = [];
  const baseRepos = new Map<string, Set<string>>();
  for (const runRepoId of reposOf(slice.id)) {
    for (const a of ancestors) {
      const row = repoRows.find(
        (r) => r.id === a.id && r.runRepoId === runRepoId && r.bundleKey,
      );
      if (!row) continue;
      bases.push({
        runRepoId,
        sliceSeq: a.seq,
        url: await deps.store.presignGet(row.bundleKey!, BUNDLE_URL_TTL_SECONDS),
      });
      const set = baseRepos.get(a.id) ?? new Set<string>();
      set.add(runRepoId);
      baseRepos.set(a.id, set);
      break;
    }
  }

  const taskRows = await deps.db
    .select({
      id: tasks.id,
      engineTaskId: tasks.engineTaskId,
      seq: tasks.seq,
      runRepoId: tasks.runRepoId,
      title: tasks.title,
      spec: tasks.spec,
    })
    .from(tasks)
    .where(and(eq(tasks.runId, run.id), eq(tasks.sliceId, slice.id)))
    .orderBy(asc(tasks.seq));
  const deps_ = taskRows.length
    ? await deps.db
        .select({
          taskId: taskDeps.taskId,
          dependsOn: tasks.engineTaskId,
        })
        .from(taskDeps)
        .innerJoin(tasks, eq(tasks.id, taskDeps.dependsOnId))
        .where(
          inArray(
            taskDeps.taskId,
            taskRows.map((t) => t.id),
          ),
        )
    : [];

  // The lineage's cases: the slice's own and its ancestors', for the repos the slice touches, and joint ones.
  const lineage = new Set([slice.seq, ...ancestors.map((a) => a.seq)]);
  const sliceRepoIds = new Set(reposOf(slice.id));
  const cases = (Array.isArray(run.plannedTestCases) ? run.plannedTestCases : [])
    .flatMap((c) => {
      const p = PlannedTestCaseConfig.safeParse(c);
      return p.success ? [p.data] : [];
    })
    .filter(
      (c) =>
        c.slice !== undefined &&
        lineage.has(c.slice) &&
        (c.runRepoId === null || sliceRepoIds.has(c.runRepoId)),
    );

  return {
    seq: slice.seq,
    sliceCount: sliceRows.length,
    title: slice.title,
    summary: slice.summary,
    ...(slice.prdExcerpt ? { prdExcerpt: slice.prdExcerpt } : {}),
    repos: [...sliceRepoIds],
    parentSeq: slice.parentSliceId
      ? (byId.get(slice.parentSliceId)?.seq ?? null)
      : null,
    ancestors: ancestors.map((a) => ({
      seq: a.seq,
      title: a.title,
      summary: a.summary,
      parentSeq: a.parentSliceId ? (byId.get(a.parentSliceId)?.seq ?? null) : null,
      repos: [...(baseRepos.get(a.id) ?? [])],
    })),
    tasks: taskRows.map((t) => ({
      engineTaskId: t.engineTaskId,
      runRepoId: t.runRepoId,
      title: t.title,
      spec: t.spec,
      dependsOn: deps_.filter((d) => d.taskId === t.id).map((d) => d.dependsOn),
      sliceSeq: slice.seq,
      num: t.seq,
    })),
    testCases: cases,
    bases,
  };
}

