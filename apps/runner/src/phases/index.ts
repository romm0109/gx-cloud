import { fetchAndRestore, restoreCheckpoint } from '../checkpoint.js';
import { startCommandLoop } from '../commands/index.js';
import type { RunnerContext } from '../context.js';
import { AiGaveUpError } from '../ai-unavailable.js';
import { tagStep } from '../errors.js';
import { log } from '../log.js';
import { isRelayHost, startRelay } from '../relay/tunnel.js';
import { crashDue, crashSandbox } from './crash.js';
import { clonePhase } from './clone.js';
import { DEMO_JOB_PHASES, isDemoJob } from './demo-job.js';
import { planPhase } from './plan.js';
import { reportNotDone, runPhase, untilStopped } from './run.js';
import { setupPhase } from './setup.js';
import { signInPhase } from './sign-in.js';
import { buildsInMainSandbox, serveMainSteps } from './main-slices.js';
import { isSliceJob, SLICE_JOB_PHASES, sliceFinishPhase } from './slice-job.js';
import { wrapUpPhase } from './wrap-up.js';

export type Phase = (ctx: RunnerContext) => Promise<void>;

/** The runner's phases, in order. */
export const PHASES: Phase[] = [
  signInPhase,
  clonePhase,
  setupPhase,
  planPhase,
  mainJobPhase,
  runPhase,
  wrapUpPhase,
];

/**
 * The end of the main sandbox's job on a sliced run (R4): planning is done and the slices are built
 * in their own sandboxes. In API key mode the runner says so (`job_finished`) and exits. A Claude
 * subscription run's main sandbox says so too, then stays up only as the login relay (R6) until
 * the server shuts it down (`shutdown`) or destroys it at the run's end. A Codex subscription run
 * has no relay: its main sandbox says so too, then builds the slices and records their demos one
 * at a time, as the server sends them (`build_slice`, `record_demo`; `main-slices.ts`), until it
 * is shut down. It never runs the slice scheduler over every slice itself.
 */
export async function mainJobPhase(ctx: RunnerContext): Promise<void> {
  if (ctx.config.job === 'slice' || ctx.config.job === 'demo') return;
  if (ctx.config.cancelRequested) return;
  if (!(ctx.state.slices?.length ?? 0)) return;
  const relays = isRelayHost(ctx);
  const builds = buildsInMainSandbox(ctx);
  if (ctx.config.accessMode !== 'api_key' && !relays && !builds) return;
  ctx.state.phase = 'running';
  ctx.api.emit({ type: 'job_finished' });
  await ctx.api.flush();
  ctx.state.jobDone = true;
  if (builds) {
    await serveMainSteps(ctx);
    return;
  }
  if (!relays) {
    log.info('planning is done, the slices build in their own sandboxes');
    return;
  }
  log.info('planning is done, this sandbox stays as the login relay');
  await relayUntilStopped(ctx);
}

/** Keeps the login relay up until it is stopped (`shutdown`). */
export async function relayUntilStopped(ctx: RunnerContext): Promise<void> {
  const relay = startRelay(ctx);
  if (!relay) return;
  // `crashSandbox` (R20): the relay host exits once it served its first call.
  if (crashDue(ctx)) {
    relay.onServed = () => {
      relay.onServed = null;
      void crashSandbox(ctx);
    };
  }
  await relay.stopped;
}

/** The phases that still run after the runner stopped for the AI provider: they report the merged work. */
const AFTER_AI_STOP: ReadonlySet<Phase> = new Set([runPhase, wrapUpPhase, sliceFinishPhase]);

/**
 * One of our agents gave up waiting for the AI provider (`AiGaveUpError`; `ai_unavailable` went
 * out): no `error` and no `finished`. The runner keeps polling commands until the server ends the
 * run through its cancel path (`cancel`, or `shutdown` when nothing merged).
 */
async function stopForAi(ctx: RunnerContext, err: AiGaveUpError): Promise<void> {
  ctx.state.aiUnavailable = true;
  log.warn('gave up waiting for the AI provider, stopping', { step: err.step });
  await ctx.api.flush();
  await untilStopped(ctx);
  reportNotDone(ctx);
}

/**
 * Runs the phases in order. A phase whose agent gave up waiting for the AI provider stops the
 * runner until the server ends the run; then only the phases that report the merged work run.
 */
export async function runPhases(
  ctx: RunnerContext,
  phases: Phase[] = PHASES,
): Promise<void> {
  let stoppedForAi = false;
  for (const phase of phases) {
    if (ctx.state?.jobDone) break;
    if (stoppedForAi && !AFTER_AI_STOP.has(phase)) continue;
    try {
      await phase(ctx);
    } catch (err) {
      if (err instanceof AiGaveUpError && !stoppedForAi) {
        await stopForAi(ctx, err);
        stoppedForAi = true;
        continue;
      }
      tagStep(err, phase.name.replace(/Phase$/, '') || 'phase');
      throw err;
    }
  }
}

/** A checkpoint this sandbox restores before its phases (a recovery's). */
export interface RestoreSource {
  kind: 'recovery';
  url: string;
  restore(file: string, signal: AbortSignal): Promise<void>;
}

/** The checkpoint to restore first: a recovery's (`restore`). Null for a fresh run. */
export function restoreSource(ctx: RunnerContext): RestoreSource | null {
  const { config } = ctx;
  if (!config.restore) return null;
  // A slice sandbox restores only its slice's branches, in `sliceRestorePhase`; a demo sandbox
  // starts from its slice's bundles.
  if (isSliceJob(ctx) || isDemoJob(ctx)) return null;
  const { checkpointUrl, mergedEngineTaskIds } = config.restore;
  return {
    kind: 'recovery',
    url: checkpointUrl,
    restore: async (file, signal) => {
      const phase = await restoreCheckpoint(ctx, file, mergedEngineTaskIds, {
        signal,
      });
      log.info('resuming after a recovery', { phase });
    },
  };
}

/** Cancelled with finished work while no sandbox was live (PRD 7.12, 7.13). */
function markCancelled(ctx: RunnerContext): void {
  if (!ctx.config.cancelRequested) return;
  // No sign-in and no more work: the wrap-up publishes only the merged work (as `handleCancel` would).
  ctx.state.stopReason = 'user_cancelled';
  ctx.state.stopped = true;
  log.info('the run was cancelled, publishing the finished work only');
}

/**
 * Starts the command loop and runs the phases. With a checkpoint to restore (run-retry PRD
 * §7.11), the download starts at once in the background while the sign-in runs (the command
 * loop runs first: sign-in codes and early answers come as commands), so the sign-in link
 * doesn't wait for a large checkpoint. The other phases start once both are done; `signInPhase`
 * doesn't run twice. A failed or timed-out restore ends the run at once, even mid sign-in.
 */
export async function runRunner(
  ctx: RunnerContext,
  opts: {
    startCommandLoop?: (ctx: RunnerContext) => unknown;
    phases?: Phase[];
    signIn?: Phase;
  } = {},
): Promise<void> {
  const startLoop = opts.startCommandLoop ?? startCommandLoop;
  const phases =
    opts.phases ??
    (isDemoJob(ctx) ? DEMO_JOB_PHASES : isSliceJob(ctx) ? SLICE_JOB_PHASES : PHASES);
  const signIn = opts.signIn ?? signInPhase;
  const source = restoreSource(ctx);
  if (!source) {
    markCancelled(ctx);
    startLoop(ctx);
    await runPhases(ctx, phases);
    return;
  }
  log.info('restoring a checkpoint while signing in', { kind: source.kind });
  const restoring = fetchAndRestore(ctx, source.url, source.restore);
  restoring.catch(() => {});
  startLoop(ctx);
  const signingIn = signIn(ctx);
  signingIn.catch(() => {});
  // Whichever fails first ends the run; otherwise both finish.
  await Promise.race([signingIn, restoring.then(() => signingIn)]);
  await restoring;
  markCancelled(ctx);
  await runPhases(
    ctx,
    phases.filter((p) => p !== signInPhase && p !== signIn),
  );
}
