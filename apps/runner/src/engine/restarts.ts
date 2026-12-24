import type { TaskState } from '@graph-execution-cloud/contracts';
import { classifyAiFailure } from '../ai-unavailable.js';
import { log } from '../log.js';
import type { AiWait } from './ai-wait.js';
import { AsyncQueue } from './queue.js';
import type { EngineEvent, EngineHandle } from './types.js';

/** A task that ends not done is restarted from scratch, up to this many attempts in all (R9). */
export const MAX_TASK_ATTEMPTS = 3;

/**
 * How many of a task agent's last output lines are kept for `classifyAiFailure`: an agent CLI that
 * hits a usage limit stops at once, so its message is among the last lines.
 */
export const OUTPUT_TAIL_LINES = 8;

/** What a restarted engine run is told: the tasks already done and the earlier failures to note. */
export interface Retry {
  /** Merged tasks (kept). */
  done: string[];
  /** Dropped tasks (never run). */
  dropped: string[];
  /** Task id → its spec's added section on the earlier failures (`failureNotes`). */
  notes: Map<string, string>;
}

/** The section added to a restarted task's spec: why the earlier attempts failed. */
export function failureNotes(causes: string[]): string {
  const lines = causes.map((c, i) => `- Attempt ${i + 1}: ${c}`);
  return [
    '## Earlier attempts failed',
    '',
    'This task was tried before and did not finish. Start from scratch and avoid the same failure. Why it failed:',
    '',
    ...lines,
  ].join('\n');
}

/**
 * An engine run that restarts its failed tasks (run redesign R9). It starts the engine run with
 * `start`; when that finishes with tasks not done that ran, while attempts and budget remain (no
 * stop), it starts another engine run for the tasks not merged: from scratch, with the earlier
 * failure reasons (`Retry.notes`), and a `task_state` `not_started` event carrying the new attempt
 * (the server's `tasks.attempt`). After `MAX_TASK_ATTEMPTS` attempts a task stays `not_done`.
 * To its reader it is one engine run: the events of each, and one `finished` at the end.
 *
 * With an `AiWait`, a task whose latest failure says the AI provider is unavailable (429, 529, 503,
 * 502, a network error, a usage limit: `classifyAiFailure`) restarts at the same attempt, without
 * that cause in its notes, once `aiWait` saw the provider answer again. When the wait gives up,
 * nothing starts again: the events end with `ai_unavailable` instead of `finished`.
 *
 * The engine's failure cause (`task_failure`) is a summary another AI call writes, so a usage
 * limit usually leaves no cause at all (the summary fails too) or one in other words. A failed
 * task with no AI-unavailable cause is therefore checked once more when its failure is unexplained
 * or its agent's last output lines (`transcript_line`, the CLI's own messages) name a limit: one
 * probe (`AiWait.check`) decides. The output alone never does (an agent's tool output can quote
 * such a message); it only adds the limit's reset time.
 */
export class RestartingEngine implements EngineHandle {
  readonly events = new AsyncQueue<EngineEvent>();
  private current: EngineHandle | null = null;
  private stopping = false;
  private readonly states = new Map<string, TaskState>();
  private readonly attempts = new Map<string, number>();
  private readonly causes = new Map<string, string[]>();
  /** Tasks whose latest failure is AI-unavailable, with what the failure said. */
  private readonly aiFailures = new Map<string, { status?: number; resetsAt?: Date }>();
  /** Each task's agent's last output lines in its current attempt (not its checks' output). */
  private readonly tails = new Map<string, string[]>();
  /** Tasks with a `task_failure` in the current engine run. */
  private readonly explained = new Set<string>();
  /** The tasks that started in the current engine run. */
  private ran = new Set<string>();

  constructor(
    private readonly start: (retry: Retry | null) => Promise<EngineHandle>,
    initial: { id: string; state: TaskState; attempt?: number }[],
    private readonly aiWait?: AiWait,
  ) {
    for (const t of initial) {
      this.states.set(t.id, t.state);
      this.attempts.set(t.id, t.attempt ?? 1);
    }
  }

  /** Starts the first engine run. */
  async begin(): Promise<void> {
    this.current = await this.start(null);
    void this.pump();
  }

  attemptOf(id: string): number {
    return this.attempts.get(id) ?? 1;
  }

  resolve(escalationId: string, r: Parameters<EngineHandle['resolve']>[1]): Promise<void> {
    return this.current!.resolve(escalationId, r);
  }

  async hardStop(): Promise<void> {
    this.stopping = true;
    await this.current?.hardStop();
  }

  snapshotDir(): string {
    return this.current!.snapshotDir();
  }

  private observe(e: EngineEvent): void {
    if (e.type === 'task_state') {
      this.states.set(e.engineTaskId, e.state);
      if (e.state === 'running' && !this.ran.has(e.engineTaskId)) {
        this.ran.add(e.engineTaskId);
        this.tails.delete(e.engineTaskId);
      }
    } else if (e.type === 'transcript_line') {
      if (!this.aiWait || e.line.source?.startsWith('Checks')) return;
      const tail = this.tails.get(e.engineTaskId) ?? [];
      tail.push(e.line.text);
      if (tail.length > OUTPUT_TAIL_LINES) tail.shift();
      this.tails.set(e.engineTaskId, tail);
    } else if (e.type === 'task_failure') {
      const id = e.engineTaskId;
      this.explained.add(id);
      const list = this.causes.get(id) ?? [];
      const ai = this.aiWait ? classifyAiFailure(e.cause) : { unavailable: false as const };
      // One reason per attempt: the latest one of this attempt counts. An AI-unavailable one isn't
      // the task's fault: it's no reason, and the attempt runs again.
      if (ai.unavailable) {
        const { unavailable: _u, ...rest } = ai;
        this.aiFailures.set(id, rest);
        delete list[this.attemptOf(id) - 1];
      } else {
        this.aiFailures.delete(id);
        list[this.attemptOf(id) - 1] = e.cause;
      }
      this.causes.set(id, list);
    }
  }

  private async pump(): Promise<void> {
    try {
      for (;;) {
        let finished: Extract<EngineEvent, { type: 'finished' }> | null = null;
        for await (const e of this.current!.events) {
          if (e.type === 'finished') {
            finished = e;
            break;
          }
          this.observe(e);
          this.events.push(e);
        }
        if (!finished) return this.events.end();
        if (!this.stopping) await this.checkUnexplained(finished.notDone);
        const retry = this.stopping ? null : this.planRetry(finished.notDone);
        if (!retry) {
          this.events.push(finished);
          return this.events.end();
        }
        if (retry.aiWait && this.aiWait) {
          const outcome = await this.aiWait.wait(retry.aiWait);
          if (this.stopping) {
            this.events.push(finished);
            return this.events.end();
          }
          if (outcome === 'gave_up') {
            this.events.push({ type: 'ai_unavailable' });
            return this.events.end();
          }
        }
        this.current = await this.start(retry);
      }
    } catch (err) {
      this.events.fail(err);
    }
  }

  /**
   * The failed tasks with no AI-unavailable cause whose failure is unexplained or whose agent's
   * last output names the AI provider being unavailable: when the probe says it is, they are
   * AI-unavailable failures too (with the output's reset time, else the probe's).
   */
  private async checkUnexplained(notDone: string[]): Promise<void> {
    const explained = new Set(this.explained);
    this.explained.clear();
    if (!this.aiWait) return;
    const suspects: { id: string; hint: { status?: number; resetsAt?: Date } }[] = [];
    for (const id of notDone) {
      if (!this.ran.has(id) || this.aiFailures.has(id)) continue;
      const out = classifyAiFailure((this.tails.get(id) ?? []).join('\n'), this.aiWait.now());
      if (out.unavailable) {
        const { unavailable: _u, ...hint } = out;
        suspects.push({ id, hint });
      } else if (!explained.has(id)) suspects.push({ id, hint: {} });
    }
    if (!suspects.length) return;
    const probe = await this.aiWait.check();
    log.info('checked the AI provider after unexplained task failures', {
      tasks: suspects.map((s) => s.id),
      answers: probe.ok,
    });
    if (probe.ok) return;
    for (const { id, hint } of suspects) {
      const status = hint.status ?? probe.status;
      const resetsAt = hint.resetsAt ?? probe.resetsAt;
      this.aiFailures.set(id, {
        ...(status !== undefined ? { status } : {}),
        ...(resetsAt ? { resetsAt } : {}),
      });
      // Not the task's fault: no failure note for this attempt.
      const list = this.causes.get(id);
      if (list) delete list[this.attemptOf(id) - 1];
    }
  }

  /** The restart for the tasks that ended not done, or null when none is left to try. */
  private planRetry(notDone: string[]): (Retry & { aiWait?: AiWaitStart }) | null {
    const failed = notDone.filter((id) => this.ran.has(id));
    const ai = failed.filter((id) => this.aiFailures.has(id));
    if (!ai.length && !failed.some((id) => this.attemptOf(id) < MAX_TASK_ATTEMPTS)) {
      this.aiFailures.clear();
      return null;
    }
    const next = new Set<string>();
    for (const id of notDone) {
      // A task that never ran (blocked behind a failed one) goes again without using an attempt,
      // and so does one the AI provider failed.
      if (this.ran.has(id) && !this.aiFailures.has(id)) {
        if (this.attemptOf(id) >= MAX_TASK_ATTEMPTS) continue;
        this.attempts.set(id, this.attemptOf(id) + 1);
      }
      next.add(id);
    }
    const waitFor = ai.map((id) => this.aiFailures.get(id)!);
    this.aiFailures.clear();
    const notes = new Map<string, string>();
    for (const id of next) {
      // An AI-unavailable failure leaves a hole in the list: only real causes make a note.
      const causes = this.causes.get(id)?.filter(Boolean);
      if (causes?.length) notes.set(id, failureNotes(causes));
      this.states.set(id, 'not_started');
      this.events.push({
        type: 'task_state',
        engineTaskId: id,
        state: 'not_started',
        attempt: this.attemptOf(id),
      });
    }
    log.info('restarting tasks that ended not done', {
      tasks: [...next].map((id) => ({ id, attempt: this.attemptOf(id) })),
      ...(ai.length ? { waitingForTheAi: ai } : {}),
    });
    this.ran = new Set();
    const ids = [...this.states.keys()];
    return {
      done: ids.filter((id) => this.states.get(id) === 'merged'),
      dropped: ids.filter((id) => this.states.get(id) === 'dropped'),
      notes,
      ...(waitFor.length ? { aiWait: aiWaitStart(waitFor) } : {}),
    };
  }
}

type AiWaitStart = Parameters<AiWait['wait']>[0];

/** What the AI wait starts from: the first status the failures named and their latest reset. */
function aiWaitStart(failures: { status?: number; resetsAt?: Date }[]): AiWaitStart {
  const status = failures.find((f) => f.status !== undefined)?.status;
  let at: Date | undefined;
  for (const f of failures)
    if (f.resetsAt && (!at || f.resetsAt.getTime() > at.getTime())) at = f.resetsAt;
  return {
    ...(status !== undefined ? { status } : {}),
    ...(at ? { resetsAt: at } : {}),
    step: 'task_agent',
  };
}
