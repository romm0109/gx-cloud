import { AiGaveUpError } from '../ai-unavailable.js';
import { join } from 'node:path';
import type { DemoResult, RunnerCommand } from '@graph-execution-cloud/contracts';
import { savePeriodicCheckpoint } from '../checkpoint.js';
import type { RunnerContext } from '../context.js';
import { classify, OursError } from '../errors.js';
import { log } from '../log.js';
import { demoStep, DEMO_TIMEOUT_MS, type DemoRepo } from './demo.js';
import type { DemoMedia } from './demo-media.js';
import { runPhase } from './run.js';
import { reportSliceFinished } from './slice-job.js';
import { sliceBranch, sliceDir } from './slices.js';
import { stackParent, worktreeOf } from './wrap-up-slices.js';

/**
 * A Codex subscription run's main sandbox (R4): its login can't be relayed, so it builds every
 * slice and records every demo itself, one step at a time, as the server tells it. After planning
 * it reports `job_finished` and waits (`serveMainSteps`) until `shutdown`:
 *
 * - `build_slice { sliceSeq }`: builds that one slice on its parent's branch (the run phase with
 *   only that slice), bundles it, reports `slice_finished` as a slice sandbox does, and saves a
 *   checkpoint.
 * - `record_demo { sliceSeq }`: records that passed slice's demo on its worktrees and reports
 *   `demo_finished`.
 *
 * Each starts in the background, so the command loop keeps polling (answers, stops). A step that
 * comes while another runs is refused (an `ours` error ack): the server sends one at a time, the
 * next once the last one's report came. So a step is over just before its report goes out. Steps
 * that come before planning is over (a recovery's, while it restores) wait for it.
 */

export type MainStepCommand = Extract<RunnerCommand, { type: 'build_slice' | 'record_demo' }>;

export class MainSteps {
  /** The step running now. */
  current: MainStepCommand | null = null;
  /** The step's work, for tests. */
  running: Promise<void> | null = null;
  private markReady!: () => void;
  /** Resolves once planning is over and the slices can be built (`serveMainSteps`). */
  readonly ready = new Promise<void>((r) => (this.markReady = r));
  private markStopped!: () => void;
  /** Resolves on `stop` (`shutdown`). */
  readonly stopped = new Promise<void>((r) => (this.markStopped = r));

  open(): void {
    this.markReady();
  }

  stop(): void {
    this.markStopped();
  }
}

/** Whether this is a Codex subscription run's main sandbox, which builds the slices itself. */
export const buildsInMainSandbox = (ctx: Pick<RunnerContext, 'config'>): boolean =>
  ctx.config.job !== 'slice' &&
  ctx.config.job !== 'demo' &&
  ctx.config.provider === 'codex' &&
  ctx.config.accessMode === 'subscription';

/** The run's step runner, made on first use. */
export function mainSteps(ctx: RunnerContext): MainSteps {
  ctx.mainSteps ??= new MainSteps();
  return ctx.mainSteps;
}

/** Planning is over: the steps the server sends run now, until the server shuts the sandbox down. */
export async function serveMainSteps(ctx: RunnerContext): Promise<void> {
  const steps = mainSteps(ctx);
  steps.open();
  log.info('planning is done, this sandbox builds the slices the server sends');
  await steps.stopped;
}

/** The `build_slice` and `record_demo` handler: starts the step in the background. */
export async function handleMainStep(ctx: RunnerContext, cmd: MainStepCommand): Promise<void> {
  const steps = mainSteps(ctx);
  // The same command again (an ack that didn't reach the server): it runs already.
  if (steps.current?.id === cmd.id) return;
  if (steps.current)
    throw new OursError(
      `${cmd.type} for slice ${cmd.payload.sliceSeq} came while ${steps.current.type} for slice ${steps.current.payload.sliceSeq} runs`,
      `command:${cmd.type}`,
    );
  steps.current = cmd;
  // The server may send the next step as soon as this one's report is in.
  const over = () => {
    if (steps.current === cmd) steps.current = null;
  };
  steps.running = (async () => {
    try {
      await steps.ready;
      if (cmd.type === 'build_slice') await buildSlice(ctx, cmd.payload.sliceSeq, over);
      else await recordDemo(ctx, cmd.payload.sliceSeq, undefined, over);
    } finally {
      over();
    }
  })().catch((err: unknown) => {
    // Gave up waiting for the AI provider (`ai_unavailable` went out): not ours; the server ends
    // the run through its cancel path.
    if (err instanceof AiGaveUpError) {
      ctx.state.aiUnavailable = true;
      log.warn('a main sandbox step gave up waiting for the AI provider', {
        type: cmd.type,
        slice: cmd.payload.sliceSeq,
      });
      return;
    }
    // A build that failed on its own (not the slice's work: that is a failed slice) is ours: the
    // server replaces the main sandbox from its checkpoint.
    log.error('a main sandbox step failed', {
      type: cmd.type,
      slice: cmd.payload.sliceSeq,
      error: String(err),
    });
    const c = classify(err, `${cmd.type}:${cmd.payload.sliceSeq}`);
    ctx.api.emit({ type: 'error', ...c });
  });
}

/**
 * Builds slice `seq` (the run phase with only that slice, on its parent's branch), saves a
 * checkpoint (the slice's state and branches), and reports its `slice_finished` with its bundles.
 * `over` is called just before the report goes out.
 */
export async function buildSlice(
  ctx: RunnerContext,
  seq: number,
  over: () => void = () => {},
): Promise<void> {
  const slice = ctx.state.slices?.find((s) => s.seq === seq);
  if (!slice) throw new OursError(`The run has no slice ${seq} to build`, `build_slice:${seq}`);
  log.info('building a slice in the main sandbox', { slice: seq });
  try {
    await runPhase(ctx, { only: seq });
  } finally {
    ctx.engine = undefined;
  }
  await savePeriodicCheckpoint(ctx);
  const repos = ctx.config.repos.filter((r) => slice.repos.includes(r.runRepoId));
  const passed = await reportSliceFinished(ctx, seq, repos, over);
  log.info('the slice is built', { slice: seq, state: passed ? 'passed' : 'failed' });
}

/**
 * Records the demo of passed slice `seq` on its worktrees (the changed files counted from what it
 * stacks on in each repo) and reports `demo_finished` (`over` is called just before). Never throws
 * for the demo's own failures: a demo that couldn't run is reported `skipped`.
 */
export async function recordDemo(
  ctx: RunnerContext,
  seq: number,
  media?: DemoMedia,
  over: () => void = () => {},
): Promise<void> {
  const slices = ctx.state.slices ?? [];
  const slice = slices.find((s) => s.seq === seq);
  if (!slice) throw new OursError(`The run has no slice ${seq} to show`, `record_demo:${seq}`);
  let result: DemoResult;
  try {
    const repos: DemoRepo[] = [];
    for (const runRepoId of slice.repos) {
      const repo = ctx.config.repos.find((r) => r.runRepoId === runRepoId);
      if (!repo) continue;
      const parent = stackParent(slices, seq, runRepoId);
      repos.push({
        repo,
        finalBaseSha: parent === undefined ? repo.baseSha : sliceBranch(repo, parent),
        dir: await worktreeOf(ctx, repo, seq),
      });
    }
    const demo = await demoStep(ctx, repos, DEMO_TIMEOUT_MS, media, {
      slice: { seq, title: slice.title, summary: slice.summary },
      workDir: join(sliceDir(ctx, seq), '.demo'),
    });
    result = demo.result ?? {
      status: 'skipped',
      reason: 'agent_failed',
      detail: 'The demo didn’t run.',
      manifestKey: null,
    };
  } catch (err) {
    if (err instanceof AiGaveUpError) throw err;
    log.error('the slice’s demo couldn’t run', { slice: seq, error: String(err) });
    result = {
      status: 'skipped',
      reason: 'app_not_started',
      detail: String(err instanceof Error ? err.message : err).slice(0, 500),
      manifestKey: null,
    };
  }
  over();
  ctx.api.emit({ type: 'demo_finished', sliceSeq: seq, demo: result, repos: [] });
  await ctx.api.flush();
  log.info('reported the slice’s demo', { slice: seq, status: result.status });
}
