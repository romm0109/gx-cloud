import type { PlannedSlice, PlannedTask, TaskState } from '@graph-execution-cloud/contracts';
import {
  runRepos,
  runs,
  sliceRepos,
  slices as slicesTable,
  taskDeps,
  tasks,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, eq, isNotNull, ne, or } from 'drizzle-orm';
import { appendRunEvent } from '../events/service.js';
import { headBranchFor } from './service.js';

type RunRow = typeof runs.$inferSelect;

/**
 * The task state changes the server accepts from the runner. A finished task (`merged`,
 * `dropped`, `not_done`) only runs again when its `attempt` increases (a recovery restarts it).
 * A `not_done` task goes back to `not_started` when the user retries it (run-retry PRD §7.4);
 * `dropped` stays final.
 */
export const TASK_TRANSITIONS: Record<TaskState, TaskState[]> = {
  not_started: ['running', 'dropped', 'not_done'],
  running: ['validating', 'escalated', 'not_done', 'dropped'],
  validating: ['merging', 'running', 'escalated', 'not_done'],
  merging: ['merged', 'running', 'not_done'],
  escalated: ['running', 'dropped', 'not_done'],
  merged: [],
  dropped: [],
  not_done: ['not_started'],
};

const FINISHED_STATES: TaskState[] = ['merged', 'dropped', 'not_done'];

export function taskTransitionAllowed(
  from: TaskState,
  to: TaskState,
  attemptIncreased: boolean,
): boolean {
  if (TASK_TRANSITIONS[from].includes(to)) return true;
  return (
    to === 'running' && attemptIncreased && FINISHED_STATES.includes(from)
  );
}

/** The problem `saveTasks` returns for a replacement after a task started. */
export const REPLACED_AFTER_START =
  'replaces the task list after a task started';

export type SaveTasksResult =
  { saved: true; count: number } | { saved: false; problem: string };

/**
 * Why a planned task list breaks the planning rules (PRD 6.4, 7.7), or null when it's valid:
 * a duplicate id, an unknown repo, a dependency on an
 * unknown task, or a cycle.
 */
export function planProblem(
  planned: PlannedTask[],
  runRepoIds: Set<string>,
): string | null {
  const byId = new Map<string, PlannedTask>();
  for (const t of planned) {
    if (byId.has(t.engineTaskId)) return `duplicate task ${t.engineTaskId}`;
    byId.set(t.engineTaskId, t);
  }
  for (const t of planned) {
    if (!runRepoIds.has(t.runRepoId))
      return `task ${t.engineTaskId} is in an unknown repo ${t.runRepoId}`;
    for (const d of t.dependsOn)
      if (!byId.has(d))
        return `task ${t.engineTaskId} depends on an unknown task ${d}`;
  }
  // Depth-first search: a task met again while it's still on the path closes a cycle.
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string): string | null => {
    if (state.get(id) === 'done') return null;
    if (state.get(id) === 'visiting')
      return `the dependencies form a cycle through task ${id}`;
    state.set(id, 'visiting');
    for (const d of byId.get(id)!.dependsOn) {
      const found = visit(d);
      if (found) return found;
    }
    state.set(id, 'done');
    return null;
  };
  for (const t of planned) {
    const found = visit(t.engineTaskId);
    if (found) return found;
  }
  return null;
}

/**
 * Why a sliced run's slice list breaks the slice rules (stacked-slices PRD §7.3, §7.4), or null:
 * no slices, a duplicate `seq`, an unknown parent, a parent cycle, an unknown repo, or a task
 * without a known slice.
 */
export function slicePlanProblem(
  planned: PlannedTask[],
  slices: PlannedSlice[],
  runRepoIds: Set<string>,
): string | null {
  if (slices.length === 0) return 'the plan has no slices';
  const parentOf = new Map<number, number | null>();
  for (const s of slices) {
    if (parentOf.has(s.seq)) return `duplicate slice ${s.seq}`;
    parentOf.set(s.seq, s.parentSeq);
  }
  for (const s of slices) {
    if (s.parentSeq !== null && !parentOf.has(s.parentSeq))
      return `slice ${s.seq} has an unknown parent ${s.parentSeq}`;
    for (const r of s.repos)
      if (!runRepoIds.has(r)) return `slice ${s.seq} is in an unknown repo ${r}`;
    const seen = new Set<number>();
    for (let at: number | null = s.seq; at !== null; at = parentOf.get(at) ?? null) {
      if (seen.has(at)) return `the slices' parents form a cycle through slice ${s.seq}`;
      seen.add(at);
    }
  }
  for (const t of planned) {
    if (t.sliceSeq === undefined || !parentOf.has(t.sliceSeq))
      return `task ${t.engineTaskId} is in an unknown slice ${t.sliceSeq}`;
  }
  return null;
}

/** A sliced run's slice branch: `gx/<run-id>-s<seq>` (stacked-slices PRD §4). */
export const sliceBranchFor = (runId: string, seq: number) =>
  `${headBranchFor(runId)}-s${seq}`;

/**
 * Saves the planner's task list as `tasks` (seq 1…n in the given order) and `task_deps` rows.
 * With `slices` (a sliced run), it also saves the `slices`, one `slice_repos` row per slice per
 * repo (its `head_branch` and the `base_ref` it stacks on) and each task's `slice_id`.
 * With `replaces`, the run's current tasks are deleted first (only before any task started);
 * without it, a run that already has tasks is left as it is, so a repeated event is harmless.
 * An invalid list saves nothing and returns the problem.
 */
export async function saveTasks(
  tx: Tx,
  run: Pick<RunRow, 'id'>,
  planned: PlannedTask[],
  { replaces, slices }: { replaces: boolean; slices?: PlannedSlice[] },
): Promise<SaveTasksResult> {
  const repoRows = await tx
    .select({ id: runRepos.id, baseBranch: runRepos.baseBranch })
    .from(runRepos)
    .where(eq(runRepos.runId, run.id));
  const repoIds = new Set(repoRows.map((r) => r.id));
  const problem =
    planProblem(planned, repoIds) ??
    (slices ? slicePlanProblem(planned, slices, repoIds) : null);
  if (problem) return { saved: false, problem };

  const [existing] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.runId, run.id))
    .limit(1);
  if (existing) {
    if (!replaces) return { saved: true, count: 0 };
    const [started] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.runId, run.id),
          or(isNotNull(tasks.startedAt), ne(tasks.state, 'not_started')),
        ),
      )
      .limit(1);
    if (started) return { saved: false, problem: REPLACED_AFTER_START };
    // Their task_deps and question_blocks rows cascade.
    await tx.delete(tasks).where(eq(tasks.runId, run.id));
    // So do the slices' slice_repos rows.
    await tx.delete(slicesTable).where(eq(slicesTable.runId, run.id));
  }

  const sliceIdOf = slices
    ? await saveSlices(tx, run.id, slices, new Map(repoRows.map((r) => [r.id, r.baseBranch])))
    : new Map<number, string>();

  if (planned.length > 0) {
    const rows = await tx
      .insert(tasks)
      .values(
        planned.map((t, i) => ({
          runId: run.id,
          seq: i + 1,
          engineTaskId: t.engineTaskId,
          runRepoId: t.runRepoId,
          title: t.title,
          spec: t.spec,
          sliceId: t.sliceSeq === undefined ? null : (sliceIdOf.get(t.sliceSeq) ?? null),
          state: 'not_started' as const,
          provider: 'claude',
        })),
      )
      .returning({ id: tasks.id, engineTaskId: tasks.engineTaskId });
    const idOf = new Map(rows.map((r) => [r.engineTaskId, r.id]));
    const depRows = planned.flatMap((t) =>
      [...new Set(t.dependsOn)].map((d) => ({
        taskId: idOf.get(t.engineTaskId)!,
        dependsOnId: idOf.get(d)!,
      })),
    );
    if (depRows.length > 0) await tx.insert(taskDeps).values(depRows);
  }

  await appendRunEvent(tx, {
    runId: run.id,
    type: 'tasks.planned',
    data: { count: planned.length, replaces },
  });
  return { saved: true, count: planned.length };
}

/**
 * Inserts a sliced run's `slices` (parents resolved) and `slice_repos` rows; returns each slice's
 * id by `seq`. In each repo a slice stacks on its nearest ancestor slice that touches the same
 * repo, else on the run repo's base branch (stacked-slices PRD §4).
 */
async function saveSlices(
  tx: Tx,
  runId: string,
  slices: PlannedSlice[],
  baseBranchOf: Map<string, string>,
): Promise<Map<number, string>> {
  const bySeq = new Map(slices.map((s) => [s.seq, s]));
  const rows = await tx
    .insert(slicesTable)
    .values(
      slices.map((s) => ({
        runId,
        seq: s.seq,
        title: s.title,
        summary: s.summary,
        prdExcerpt: s.prdExcerpt ?? null,
        state: 'pending' as const,
      })),
    )
    .returning({ id: slicesTable.id, seq: slicesTable.seq });
  const idOf = new Map(rows.map((r) => [r.seq, r.id]));
  for (const s of slices) {
    if (s.parentSeq === null) continue;
    await tx
      .update(slicesTable)
      .set({ parentSliceId: idOf.get(s.parentSeq)! })
      .where(eq(slicesTable.id, idOf.get(s.seq)!));
  }
  const baseRef = (s: PlannedSlice, runRepoId: string): string => {
    for (let p = s.parentSeq; p !== null; p = bySeq.get(p)!.parentSeq) {
      if (bySeq.get(p)!.repos.includes(runRepoId)) return sliceBranchFor(runId, p);
    }
    return baseBranchOf.get(runRepoId)!;
  };
  const repoRows = slices.flatMap((s) =>
    [...new Set(s.repos)].map((runRepoId) => ({
      sliceId: idOf.get(s.seq)!,
      runRepoId,
      // A one-slice plan is a plain run: its PR branch is `gx/<run>`.
      headBranch:
        slices.length === 1 ? headBranchFor(runId) : sliceBranchFor(runId, s.seq),
      baseRef: baseRef(s, runRepoId),
    })),
  );
  if (repoRows.length > 0) await tx.insert(sliceRepos).values(repoRows);
  return idOf;
}
