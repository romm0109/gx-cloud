import type { AgentRole } from '@graph-execution-cloud/contracts';
import { ANSI_RE } from '@graph-execution-cloud/shared';
import { parseAgentUsageLine, type AgentUsage } from '../agents/usage.js';

/**
 * Run metrics from the engine CLI's stdout (`docs/prd/eval-metrics.md` §2.1, §2.3), checked
 * against graph-execution 2.0.8. The engine prints each agent's output with a prefix naming it,
 * and its providers pass the CLI's usage line (Claude's `result`, Codex's `turn.completed`)
 * through as it is:
 *
 * | line                                                         | what                                |
 * | ------------------------------------------------------------ | ----------------------------------- |
 * | `[<taskId>] <output>` (`dist/runner/run.js`)                  | the task agent (fix rounds too)     |
 * | `[resolver <taskId>] <output>` (`dist/agents/resolver.js`)    | the merge resolver of a task        |
 * | `[fixer <label>] <output>` (`dist/agents/fixer.js`)           | the review fixer                    |
 * | `[reviewer <label>]` / `[tester <label>]` (`reviewer.js`)     | a diff reviewer / the live tester   |
 * | `task <id>: merge conflict in a, b; running the resolver`     | a task's merge conflicted           |
 * | `task <id>: resolver <reason>; retry N/M`                     | the resolver's next attempt         |
 * | `task <id>: merged`                                           | the task's merge is in              |
 * | `task <id> failed: <cause> (retry: …)`                        | the task failed (a conflicted merge: unresolved) |
 *
 * Stdout is read rather than `logs/<label>.log` because the merge resolver writes into its task's
 * log file, and an engine run resumed in the same folder would have its log files read again from
 * the start, but never its old stdout.
 */

export type EngineOutputEvent =
  | {
      type: 'agent_usage';
      role: AgentRole;
      /** The engine task the agent worked on, when the prefix names one. */
      taskId?: string;
      usage: AgentUsage;
    }
  | {
      type: 'merge';
      taskId: string;
      conflicted: boolean;
      conflictedFiles: string[];
      outcome: 'clean' | 'resolved' | 'unresolved';
      resolverAttempts: number;
      detail: string | null;
      startedAt?: Date;
      finishedAt: Date;
    };

/** A longer line is dropped (a runaway line without a newline); usage lines are far shorter. */
export const MAX_ENGINE_LINE_CHARS = 1_000_000;

const PREFIX_RE = /^\[([^\]\s]+)(?: ([^\]]+))?\] (.*)$/;
const CONFLICT_RE = /^task (\S+): merge conflict in (.*); running the resolver\s*$/;
const RETRY_RE = /^task (\S+): resolver .*; retry (\d+)\/\d+\s*$/;
const MERGED_RE = /^task (\S+): merged\s*$/;
const FAILED_RE = /^task (\S+) failed: (.+?)(?: \(retry: \w+\))?\s*$/;

const ROLE_OF_PREFIX: Record<string, AgentRole> = {
  resolver: 'merge_resolver',
  fixer: 'fixer',
  reviewer: 'reviewer',
  tester: 'tester',
};

interface OpenMerge {
  files: string[];
  attempts: number;
  startedAt: Date;
}

/**
 * Splits the engine's stdout (or stderr) into lines and reports agent usage and task merges.
 * `now` is the clock for merge times (tests). Never throws: a line it can't read is skipped.
 */
export function engineOutputReader(
  onEvent: (e: EngineOutputEvent) => void,
  now: () => Date = () => new Date(),
): { push(chunk: string): void; end(): void } {
  let partial = '';
  const open = new Map<string, OpenMerge>();
  const emit = (e: EngineOutputEvent) => {
    try {
      onEvent(e);
    } catch {
      // Recording a metric never stops the engine's output.
    }
  };

  const line = (raw: string) => {
    const l = raw.replace(ANSI_RE, '').replace(/\r$/, '');
    const prefixed = PREFIX_RE.exec(l);
    if (prefixed) {
      const usage = parseAgentUsageLine(prefixed[3]!);
      if (!usage) return;
      const [, first, second] = prefixed;
      if (second === undefined) {
        emit({ type: 'agent_usage', role: 'task', taskId: first!, usage });
        return;
      }
      const role = ROLE_OF_PREFIX[first!] ?? 'other';
      emit({
        type: 'agent_usage',
        role,
        ...(role === 'merge_resolver' ? { taskId: second.trim() } : {}),
        usage,
      });
      return;
    }
    let m = CONFLICT_RE.exec(l);
    if (m) {
      open.set(m[1]!, {
        files: m[2]!
          .split(', ')
          .map((f) => f.trim())
          .filter(Boolean),
        attempts: 1,
        startedAt: now(),
      });
      return;
    }
    m = RETRY_RE.exec(l);
    if (m) {
      const o = open.get(m[1]!);
      if (o) o.attempts = Math.max(o.attempts, Number(m[2]));
      return;
    }
    m = MERGED_RE.exec(l);
    if (m) {
      const taskId = m[1]!;
      const o = open.get(taskId);
      open.delete(taskId);
      emit({
        type: 'merge',
        taskId,
        conflicted: Boolean(o),
        conflictedFiles: o?.files ?? [],
        outcome: o ? 'resolved' : 'clean',
        resolverAttempts: o?.attempts ?? 0,
        detail: null,
        ...(o ? { startedAt: o.startedAt } : {}),
        finishedAt: now(),
      });
      return;
    }
    m = FAILED_RE.exec(l);
    if (m) {
      const taskId = m[1]!;
      const o = open.get(taskId);
      if (!o) return;
      open.delete(taskId);
      emit({
        type: 'merge',
        taskId,
        conflicted: true,
        conflictedFiles: o.files,
        outcome: 'unresolved',
        resolverAttempts: o.attempts,
        detail: m[2]!.trim(),
        startedAt: o.startedAt,
        finishedAt: now(),
      });
    }
  };

  const safeLine = (l: string) => {
    try {
      line(l);
    } catch {
      // A line we can't read is no reason to stop reading.
    }
  };

  return {
    push(chunk) {
      const lines = (partial + chunk).split('\n');
      partial = lines.pop() ?? '';
      if (partial.length > MAX_ENGINE_LINE_CHARS) partial = '';
      for (const l of lines) safeLine(l);
    },
    end() {
      if (partial) safeLine(partial);
      partial = '';
      // A conflicted merge the engine never finished (it stopped or crashed): not resolved.
      for (const [taskId, o] of open) {
        emit({
          type: 'merge',
          taskId,
          conflicted: true,
          conflictedFiles: o.files,
          outcome: 'unresolved',
          resolverAttempts: o.attempts,
          detail: 'The engine stopped before the merge finished.',
          startedAt: o.startedAt,
          finishedAt: now(),
        });
      }
      open.clear();
    },
  };
}
