import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ANSI_RE } from '@graph-execution-cloud/shared';

/**
 * Live agent output from the engine's log files.
 *
 * graph-execution (`writeAgentLogs` in `dist/ui/store.js`) appends every agent's output to
 * `<runDir>/logs/<logFileName(label)>`, where the file name is the agent's `label` with every
 * run of characters other than letters, digits, `.`, `_` and `-` replaced by `-`. The labels
 * that exist (`dist/runner/run.js`, `dist/agents/*.js`):
 *
 * | file name pattern                  | agent / log                                  | task id | source            |
 * | ---------------------------------- | -------------------------------------------- | ------- | ----------------- |
 * | `<taskId>.log`                     | the task agent                               | taskId  | `Coder`           |
 * | `<taskId>-validate-N.log`          | failed checks output of round N              | taskId  | `Checks round N`  |
 * | `task-<taskId>-fix-round-N.log`    | the task's fix agent, round N                | taskId  | `Fix round N`     |
 * | `task-<taskId>-merge-resolver.log` | the merge conflict resolver                  | taskId  | `Merge`           |
 * | `<kind>-rN.log`                    | reviewers (code review, live test, custom)   | none    | dropped           |
 * | `fix-rN[-vV].log`                  | the integration fixer                        | none    | dropped           |
 * | `summary-<nodeId>.log`, `integration-<repo>.log` | run-level agents               | none    | dropped           |
 *
 * Reviewers and the integration fixer work on the whole run, so their output has no task to
 * attach to and is dropped (the spec's `Review round N` source can't be attributed to a
 * task with this graph-execution version). Task ids are the
 * cloud's engine task ids; callers drop lines of files whose id isn't a known task.
 */

/** Which task and source a log file belongs to, or null for a run-level file. */
export function classifyLogFile(
  fileName: string,
): { taskId: string; source: string } | null {
  if (!fileName.endsWith('.log')) return null;
  const base = fileName.slice(0, -'.log'.length);
  if (!base) return null;
  let m = /^task-(.+)-fix-round-(\d+)$/.exec(base);
  if (m) return { taskId: m[1]!, source: `Fix round ${m[2]}` };
  m = /^(?:task-)?(.+)-merge-resolver$/.exec(base);
  if (m) return { taskId: m[1]!, source: 'Merge' };
  m = /^(.+)-validate-(\d+)$/.exec(base);
  if (m) return { taskId: m[1]!, source: `Checks round ${m[2]}` };
  if (
    /^summary-/.test(base) ||
    /^integration-/.test(base) ||
    /-r\d+$/.test(base) ||
    /-r\d+-v\d+$/.test(base)
  )
    return null;
  return { taskId: base, source: 'Coder' };
}

export interface FollowedLine {
  taskId: string;
  source: string;
  text: string;
}

export interface LogFollowerFs {
  list(dir: string): string[];
  size(path: string): number;
  /** Reads `length` bytes from `position`. */
  read(path: string, position: number, length: number): Buffer;
}

const realFs: LogFollowerFs = {
  list: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
  size: (path) => statSync(path).size,
  read: (path, position, length) => {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(length);
      const n = readSync(fd, buf, 0, length, position);
      return buf.subarray(0, n);
    } finally {
      closeSync(fd);
    }
  },
};

interface FileState {
  offset: number;
  /** Bytes of an unfinished last line. */
  partial: Buffer;
  info: { taskId: string; source: string } | null;
}

/**
 * Polls a log directory and reports each new complete line of the files that belong to a task.
 */
export class LogFollower {
  private readonly files = new Map<string, FileState>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly dir: string,
    private readonly onLine: (line: FollowedLine) => void,
    private readonly opts: { intervalMs?: number; fs?: LogFollowerFs } = {},
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.poll(), this.opts.intervalMs ?? 2000);
    this.timer.unref?.();
  }

  /** Stops polling after one last read; an unfinished last line is emitted too. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.poll();
    for (const st of this.files.values()) {
      if (st.partial.length > 0) {
        this.emitText(st, st.partial.toString('utf8'));
        st.partial = Buffer.alloc(0);
      }
    }
  }

  /** One pass over the directory. */
  poll(): void {
    const fs = this.opts.fs ?? realFs;
    for (const name of fs.list(this.dir)) {
      let st = this.files.get(name);
      if (!st) {
        st = {
          offset: 0,
          partial: Buffer.alloc(0),
          info: classifyLogFile(name),
        };
        this.files.set(name, st);
      }
      if (!st.info) continue;
      try {
        const path = join(this.dir, name);
        const size = fs.size(path);
        if (size < st.offset) {
          st.offset = 0;
          st.partial = Buffer.alloc(0);
        }
        if (size === st.offset) continue;
        const chunk = fs.read(path, st.offset, size - st.offset);
        st.offset += chunk.length;
        let data = Buffer.concat([st.partial, chunk]);
        let nl: number;
        while ((nl = data.indexOf(0x0a)) >= 0) {
          this.emitText(st, data.subarray(0, nl).toString('utf8'));
          data = data.subarray(nl + 1);
        }
        st.partial = Buffer.from(data);
      } catch {
        // The file vanished or is being written; the next pass tries again.
      }
    }
  }

  private emitText(st: FileState, raw: string): void {
    if (!st.info) return;
    const text = raw.replace(/\r$/, '').replace(ANSI_RE, '');
    if (text.trim() === '') return;
    this.onLine({ taskId: st.info.taskId, source: st.info.source, text });
  }
}
