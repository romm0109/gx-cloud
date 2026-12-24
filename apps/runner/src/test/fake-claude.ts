import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

/** A canned `claude` reply: the model's text (wrapped in the CLI's JSON envelope), or a raw process outcome. */
export type CannedReply =
  | string
  | { raw: string; code?: number; stderr?: string }
  | { hang: true }
  /** Starts a real process instead (tests of killing): gets the CLI's spawn options. */
  | { run: (opts: SpawnCall['opts']) => ChildProcess };

export interface SpawnCall {
  file: string;
  args: string[];
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; detached?: boolean };
  stdin: string;
  killed: string | null;
}

/** The CLI's `--output-format json` envelope around `text`. */
export const envelope = (text: string) =>
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: text,
    session_id: 's',
  });

/**
 * A stand-in for `child_process.spawn` that answers each call with the next canned reply.
 * Use it as `vi.mock('node:child_process', ...)`'s `spawn`.
 */
export function fakeClaude() {
  const replies: CannedReply[] = [];
  const calls: SpawnCall[] = [];
  const spawn = (file: string, args: string[], opts: SpawnCall['opts']) => {
    const call: SpawnCall = {
      file,
      args: [...args],
      opts,
      stdin: '',
      killed: null,
    };
    calls.push(call);
    const reply = replies.shift() ?? {
      raw: '',
      code: 1,
      stderr: 'no canned reply left',
    };
    if (typeof reply === 'object' && 'run' in reply) return reply.run(opts);
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      stdin: EventEmitter & { end(data?: string): void };
      kill(sig?: string): boolean;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const finish = (code: number) =>
      setImmediate(() => child.emit('close', code));
    child.kill = (sig = 'SIGTERM') => {
      call.killed = sig;
      finish(137);
      return true;
    };
    child.stdin = Object.assign(new EventEmitter(), {
      end(data?: string) {
        call.stdin = data ?? '';
        if (typeof reply === 'object' && 'hang' in reply) return;
        setImmediate(() => {
          if (typeof reply === 'string') {
            child.stdout.emit('data', Buffer.from(envelope(reply)));
            finish(0);
          } else {
            if (reply.raw) child.stdout.emit('data', Buffer.from(reply.raw));
            if (reply.stderr)
              child.stderr.emit('data', Buffer.from(reply.stderr));
            finish(reply.code ?? 0);
          }
        });
      },
    });
    return child;
  };
  return { spawn, replies, calls };
}
