import type { TaskState } from '@graph-execution-cloud/contracts';

/**
 * "Blocked" is derived, never stored (data model §7). A task is blocked when an open question
 * lists it in `question_blocks`, or when one of its dependencies, directly or indirectly, is
 * `escalated`. `waitingOn` is the `seq` of the escalated task it waits on (null when unknown).
 */

export interface BlockedTaskInput {
  id: string;
  seq: number;
  state: TaskState;
}

export interface OpenQuestionBlock {
  taskId: string;
  /** The task the question's escalation is about, if it has one. */
  escalatedTaskId: string | null;
}

export function blockedTaskIds(
  tasks: BlockedTaskInput[],
  deps: { taskId: string; dependsOnId: string }[],
  openQuestionBlocks: OpenQuestionBlock[],
): Map<string, { waitingOn: number | null }> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const depsOf = new Map<string, string[]>();
  for (const d of deps)
    depsOf.set(d.taskId, [...(depsOf.get(d.taskId) ?? []), d.dependsOnId]);

  /** The first escalated task among the task's dependencies (depth-first, nearest first). */
  const escalatedAncestor = (taskId: string): BlockedTaskInput | null => {
    const seen = new Set<string>([taskId]);
    let frontier = depsOf.get(taskId) ?? [];
    while (frontier.length > 0) {
      const next: string[] = [];
      for (const id of [...frontier].sort(
        (a, b) => (byId.get(a)?.seq ?? 0) - (byId.get(b)?.seq ?? 0),
      )) {
        if (seen.has(id)) continue;
        seen.add(id);
        const t = byId.get(id);
        if (!t) continue;
        if (t.state === 'escalated') return t;
        next.push(...(depsOf.get(id) ?? []));
      }
      frontier = next;
    }
    return null;
  };

  const result = new Map<string, { waitingOn: number | null }>();
  for (const t of tasks) {
    const ancestor = escalatedAncestor(t.id);
    if (ancestor) {
      result.set(t.id, { waitingOn: ancestor.seq });
      continue;
    }
    const block = openQuestionBlocks.find((b) => b.taskId === t.id);
    if (block) {
      const esc = block.escalatedTaskId
        ? byId.get(block.escalatedTaskId)
        : undefined;
      result.set(t.id, { waitingOn: esc?.seq ?? null });
    }
  }
  return result;
}
