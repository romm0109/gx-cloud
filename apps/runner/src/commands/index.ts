import type { RunnerCommand } from '@graph-execution-cloud/contracts';
import { RunnerApiError } from '../api.js';
import type { RunnerContext } from '../context.js';
import { classify } from '../errors.js';
import { parseIsoTime } from '../engine/sandbox-ai-wait.js';
import { log } from '../log.js';
import { handleMainStep } from '../phases/main-slices.js';
import { handleSignInCode } from '../phases/sign-in.js';
import { handleAnswers, handleApproval } from '../questions.js';
import {
  handleCancel,
  handleHardStop,
  handlePreparePause,
} from './stops.js';

export type CommandHandler<T extends RunnerCommand['type']> = (
  ctx: RunnerContext,
  cmd: Extract<RunnerCommand, { type: T }>,
) => Promise<void>;

/**
 * The handler of each command type. Later features add theirs (answers, approval, stops,
 * prepare_pause, sign_in_code). A command without a handler is logged and acknowledged.
 */
export const COMMAND_HANDLERS: {
  [K in RunnerCommand['type']]?: CommandHandler<K>;
} = {
  // The run ended on the server (a cancel with nothing finished): ack, stop and exit. The server destroys the sandbox.
  shutdown: async (ctx, cmd) => {
    await ctx.api.ack(cmd.id);
    ctx.relay?.stop();
    ctx.mainSteps?.stop();
    await ctx.engine?.hardStop().catch(() => undefined);
    await ctx.api.flush();
    ctx.api.exit(0);
  },
  hard_stop: handleHardStop,
  prepare_pause: handlePreparePause,
  cancel: handleCancel,
  answers: handleAnswers,
  approval: handleApproval,
  sign_in_code: handleSignInCode,
  // A Codex subscription run's main sandbox (R4): each starts in the background.
  build_slice: handleMainStep,
  record_demo: handleMainStep,
};

/** Runs one command's handler, then acknowledges it (`sign_in_code`'s handler acks with Claude's answer). */
export async function handleCommand(
  ctx: RunnerContext,
  cmd: RunnerCommand,
): Promise<void> {
  const handler = COMMAND_HANDLERS[cmd.type] as
    CommandHandler<typeof cmd.type> | undefined;
  if (handler) await handler(ctx, cmd as never);
  else
    log.warn('command without a handler, acknowledging it', {
      id: cmd.id,
      type: cmd.type,
    });
  // `sign_in_code`'s handler acks with Claude's answer; `shutdown`'s acks before it exits.
  if (cmd.type !== 'sign_in_code' && !(handler && cmd.type === 'shutdown'))
    await ctx.api.ack(cmd.id);
}

/**
 * Keeps the server's clock (its `now` minus ours) and its AI reset time from a long poll's answer:
 * the AI wait follows the server's clock, so a moved dev/test clock ends it.
 */
export function recordServerTime(
  ctx: RunnerContext,
  meta: { now?: string | undefined; aiResetsAt?: string | null | undefined },
): void {
  const now = parseIsoTime(meta.now);
  if (now) ctx.state.serverOffsetMs = now.getTime() - Date.now();
  if (meta.aiResetsAt !== undefined) ctx.state.aiResetsAt = parseIsoTime(meta.aiResetsAt);
}

/**
 * Long-polls the commands forever and handles each in order. Returns a `stop` for tests.
 * A failed poll is retried with backoff; a failed handler is logged and retried on the next poll.
 */
export function startCommandLoop(
  ctx: RunnerContext,
  opts: { waitSeconds?: number } = {},
): { stop(): void; done: Promise<void> } {
  let stopped = false;
  const wait = opts.waitSeconds ?? 30;
  const done = (async () => {
    let delay = 500;
    while (!stopped) {
      try {
        const commands = await ctx.api.pollCommands(wait, (meta) =>
          recordServerTime(ctx, meta),
        );
        delay = 500;
        for (const cmd of commands) {
          if (stopped) return;
          try {
            await handleCommand(ctx, cmd);
          } catch (err) {
            if (err instanceof RunnerApiError && err.status === 410) return;
            log.error('command failed', {
              id: cmd.id,
              type: cmd.type,
              error: String(err),
            });
            // Never re-polled forever: ack it with the error and tell the server (ours).
            const c = classify(err, `command:${cmd.type}`);
            ctx.api.emit({ type: 'error', ...c, kind: 'ours' });
            const acked =
              cmd.type === 'sign_in_code'
                ? ctx.api.ackSignIn(cmd.id, { ok: false, message: c.cause })
                : ctx.api.ack(cmd.id, { error: c.cause });
            await acked.catch(() => undefined);
          }
        }
      } catch (err) {
        if (err instanceof RunnerApiError && err.status === 410) return;
        if (stopped) return;
        log.warn('polling commands failed, retrying', {
          delayMs: delay,
          error: String(err),
        });
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 30_000);
      }
    }
  })();
  return {
    stop() {
      stopped = true;
    },
    done,
  };
}
