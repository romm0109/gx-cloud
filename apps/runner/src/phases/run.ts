import { plainRun } from './slice-words.js';
import {
  EngineGraph,
  JOINT_REPO,
  MAX_ENGINE_GRAPH_BYTES,
  testPlanResult,
  type PlannedTask,
  type RunnerEvent,
  type TaskState,
  type TestPlanResult,
} from '@graph-execution-cloud/contracts';
import { sliceSpec } from './slice-spec.js';
import { redact } from '@graph-execution-cloud/shared';
import {
  CHECKPOINT_INTERVAL_MS,
  resumePhase,
  savePeriodicCheckpoint,
} from '../checkpoint.js';
import type { RunnerContext } from '../context.js';
import type { PlannedTestCase } from '../agents/types.js';
import { createEngine } from '../engine/index.js';
import { RestartingEngine, type Retry } from '../engine/restarts.js';
import { aiWaitOf } from '../engine/sandbox-ai-wait.js';
import { classifyAiFailure } from '../ai-unavailable.js';
import type {
  EngineAdapter,
  EngineEvent,
  EngineHandle,
} from '../engine/types.js';
import { log } from '../log.js';
import { routeAnswer } from '../questions.js';
import { repoDir } from '../repos.js';
import { TranscriptWriter } from '../transcripts.js';
import { crashDue, crashSandbox } from './crash.js';
import { setupOf } from './wrap-up.js';
import {
  ancestorsOf,
  prepareSliceWorktrees,
  SliceScheduler,
  sliceCases,
  sliceDir,
  sliceHeads,
  sliceRepoDir,
} from './slices.js';
import { prepareSlice } from './wrap-up-slices.js';
import {
  createEscalationHandler,
  type EscalationEvent,
  type EscalationHandler,
} from './escalations.js';
import { progress } from '../progress.js';
import { toolchainEnvOf } from '../toolchain/index.js';

export type { EscalationEvent };
export type EscalationHook = (
  ctx: RunnerContext,
  e: EscalationEvent,
) => Promise<void>;

/** At most one activity line per task per this many ms (the last one is always sent). */
export const ACTIVITY_THROTTLE_MS = 1000;
/** Live (running, validating, merging) tasks' changed transcripts are uploaded this often. */
export const TRANSCRIPT_UPLOAD_MS = 10_000;

const UPLOAD_ON: string[] = ['merged', 'dropped', 'not_done', 'escalated'];

const handlers = new WeakMap<RunnerContext, EscalationHandler>();

/** The default hook: the run phase's escalation handler (arbiter, question or decision). */
const defaultEscalationHandler: EscalationHook = async (ctx, e) => {
  const handler = handlers.get(ctx);
  if (!handler)
    throw new Error(
      'An escalation arrived before the run phase started the engine',
    );
  // Each escalation runs on its own task (the arbiter can take minutes), so the other tasks keep
  // running. A failure is reported as an `ours` error, which recovers the run from its checkpoint.
  void handler.onEscalation(e).catch((err: unknown) => {
    log.error('handling an escalation failed', {
      escalationId: e.escalationId,
      error: String(err),
    });
    ctx.api.emit({
      type: 'error',
      kind: 'ours',
      step: `escalation:${e.escalationId}`,
      cause: String(err).slice(0, 2000),
    });
  });
};

/** What the run phase does with an engine escalation. Tests replace it with `setEscalationHandler`. */
export let onEscalation: EscalationHook = defaultEscalationHandler;

/** Replaces the escalation hook; without an argument, restores the default. */
export function setEscalationHandler(
  fn: EscalationHook = defaultEscalationHandler,
): void {
  onEscalation = fn;
}

/** Sends each task's activity at most once per `ACTIVITY_THROTTLE_MS`, holding back the latest. */
class ActivityThrottle {
  private readonly lastSent = new Map<string, number>();
  private readonly pending = new Map<
    string,
    { activity: string | null; timer: NodeJS.Timeout }
  >();

  constructor(
    private readonly send: (
      engineTaskId: string,
      activity: string | null,
    ) => void,
  ) {}

  push(engineTaskId: string, activity: string | null): void {
    const now = Date.now();
    const last = this.lastSent.get(engineTaskId);
    const held = this.pending.get(engineTaskId);
    if (held) {
      held.activity = activity;
      return;
    }
    if (last === undefined || now - last >= ACTIVITY_THROTTLE_MS) {
      this.lastSent.set(engineTaskId, now);
      this.send(engineTaskId, activity);
      return;
    }
    const timer = setTimeout(
      () => this.flush(engineTaskId),
      ACTIVITY_THROTTLE_MS - (now - last),
    );
    this.pending.set(engineTaskId, { activity, timer });
  }

  /** Sends the task's held-back line now. */
  flush(engineTaskId: string): void {
    const held = this.pending.get(engineTaskId);
    if (!held) return;
    clearTimeout(held.timer);
    this.pending.delete(engineTaskId);
    this.lastSent.set(engineTaskId, Date.now());
    this.send(engineTaskId, held.activity);
  }

  flushAll(): void {
    for (const id of [...this.pending.keys()]) this.flush(id);
  }
}

/**
 * Runs the planned tasks with the engine, at most `agentsAtOnce` at once, and forwards what it
 * reports: task states, activity lines, change stats and transcripts. Returns when the engine
 * finishes, with the tasks that aren't done in `ctx.state.notDone`. With `only`, it builds that
 * one slice (a Codex subscription run's `build_slice`, R4): its ancestors passed already.
 */
export async function runPhase(
  ctx: RunnerContext,
  opts: { only?: number } = {},
): Promise<void> {
  // Restored after the tasks were done: the wrap-up runs again.
  if (resumePhase(ctx) === 'opening_prs') return;
  ctx.state.phase = 'running';
  if (ctx.state.stopReason) {
    // A hard stop before any task started (or a cancel restored with finished work): nothing
    // runs. A sliced run's finished work is on its slice branches.
    reportNotDone(ctx);
    return;
  }
  const engine = createEngine(ctx.env, ctx.config, () => aiWaitOf(ctx));
  const engineTasks = [...ctx.state.tasks.values()];
  const left = engineTasks.filter(
    (t) => opts.only === undefined || t.sliceSeq === opts.only,
  ).filter(
    (t) => t.state !== 'merged' && t.state !== 'dropped',
  ).length;
  // `crashSandbox`: a replacement with nothing left to merge crashes at once, so `times` counts every sandbox.
  if (left === 0 && ctx.config.restore && crashDue(ctx)) await crashSandbox(ctx);
  progress(
    ctx,
    `Agents are starting on ${left} ${left === 1 ? 'task' : 'tasks'}`,
  );
  // The fake scenario's `badEvent`: one progress line over its limit; `emit` shortens it (R10).
  if (ctx.scenario?.badEvent) progress(ctx, 'x'.repeat(400));
  // Every run is a sliced build (run redesign R8). A slice sandbox builds one slice; a passed
  // slice's demo is a demo sandbox's job (R13).
  const scheduler = sliceScheduler(ctx, engine, opts.only);
  scheduler.begin();
  const handle: EngineHandle = scheduler;
  ctx.engine = handle;
  handlers.set(
    ctx,
    createEscalationHandler({
      api: ctx.api,
      engine: handle,
      arbiter: ctx.agents.arbiter,
      config: ctx.config,
      secrets: ctx.secrets,
      tasks: ctx.state.tasks,
      repoDir: (fullName) => repoDir(ctx, fullName),
      // An added task goes in the escalated task's slice, so only its repos.
      addableRepos: (engineTaskId: string) => {
        const seq = ctx.state.tasks.get(engineTaskId)?.sliceSeq;
        const slice = ctx.state.slices?.find((s) => s.seq === seq);
        return slice ? new Set(slice.repos) : null;
      },
      routeAnswer: (questionId, route) => routeAnswer(ctx, questionId, route),
      pending: ctx.state.escalationQuestions,
      engineIdle: () => Boolean(ctx.state.engineIdle),
    }),
  );
  // A stop that came while the engine was starting.
  if (ctx.state.stopReason) await handle.hardStop();

  const transcripts = new TranscriptWriter(ctx);
  const activity = new ActivityThrottle((engineTaskId, text) =>
    ctx.api.emit({
      type: 'task_activity',
      engineTaskId,
      activity: text === null ? null : redact(text, ctx.secrets),
    }),
  );
  const timer = setInterval(() => {
    transcripts.uploadLive((id) => ctx.state.tasks.get(id)?.state);
  }, TRANSCRIPT_UPLOAD_MS);
  timer.unref?.();
  // Periodic checkpoints (reason `periodic`): after each merged task, and every 5 minutes while tasks run.
  let checkpoint: Promise<void> = Promise.resolve();
  // The third failed checkpoint in a row throws an `OursError`: it ends this loop.
  let checkpointError: unknown;
  // `crashSandbox` (R20): the first merged task of this process, once its checkpoint is saved.
  let crashed = false;
  const checkpointNow = (afterMerge = false) => {
    const crash = afterMerge && !crashed && crashDue(ctx);
    if (crash) crashed = true;
    checkpoint = savePeriodicCheckpoint(ctx).then(async () => {
      if (crash) await crashSandbox(ctx);
    });
    checkpoint.catch((err) => {
      checkpointError ??= err;
    });
  };
  const checkpointTimer = setInterval(() => {
    if (!ctx.state.engineIdle) checkpointNow();
  }, CHECKPOINT_INTERVAL_MS);
  checkpointTimer.unref?.();

  try {
    for await (const e of handle.events) {
      if (checkpointError) throw checkpointError;
      switch (e.type) {
        case 'task_state': {
          // The held-back activity line belongs before the state change.
          activity.flush(e.engineTaskId);
          ctx.state.engineIdle = false;
          const task = ctx.state.tasks.get(e.engineTaskId);
          if (task) {
            task.state = e.state;
            if (e.attempt !== undefined) task.attempt = e.attempt;
            if (e.summary) task.summary = redact(e.summary, ctx.secrets);
          }
          ctx.api.emit({
            type: 'task_state',
            engineTaskId: e.engineTaskId,
            state: e.state,
            summary:
              e.summary === undefined ? null : redact(e.summary, ctx.secrets),
            ...(e.attempt !== undefined ? { attempt: e.attempt } : {}),
          });
          if (UPLOAD_ON.includes(e.state))
            await transcripts.upload(e.engineTaskId);
          // A task that ended not done too, so a recovery restores the run as it was.
          if (e.state === 'merged' || e.state === 'not_done')
            checkpointNow(e.state === 'merged');
          break;
        }
        case 'task_activity':
          if (e.step) {
            // A step change goes out at once, after the held-back line.
            activity.flush(e.engineTaskId);
            ctx.api.emit({
              type: 'task_activity',
              engineTaskId: e.engineTaskId,
              activity: e.activity === null ? null : redact(e.activity, ctx.secrets),
              step: e.step,
            });
          } else activity.push(e.engineTaskId, e.activity);
          break;
        case 'task_failure': {
          const cause = redact(e.cause, ctx.secrets).slice(0, 500).trim();
          const ai = classifyAiFailure(e.cause);
          if (ai.unavailable)
            log.warn('a task failed because the AI provider is unavailable', {
              task: e.engineTaskId,
              ...(ai.status !== undefined ? { status: ai.status } : {}),
              ...(ai.resetsAt ? { resetsAt: ai.resetsAt.toISOString() } : {}),
              message: cause,
            });
          if (cause)
            ctx.api.emit({
              type: 'task_failure',
              engineTaskId: e.engineTaskId,
              cause,
              verdict: e.verdict,
            });
          break;
        }
        case 'task_diff':
          ctx.api.emit({
            type: 'task_diff',
            engineTaskId: e.engineTaskId,
            linesAdded: e.linesAdded,
            linesDeleted: e.linesDeleted,
            files: e.files,
          });
          break;
        case 'review_results':
          ctx.api.emit({
            type: 'review_results',
            runRepoId: e.runRepoId,
            reviewers: redactDeep(e.reviewers, ctx.secrets) as typeof e.reviewers,
            ...(e.sliceSeq !== undefined ? { sliceSeq: e.sliceSeq } : {}),
          });
          break;
        case 'engine_graph': {
          const event = engineGraphEvent(
            e.runRepoId,
            redactDeep(e.graph, ctx.secrets),
            e.sliceSeq,
          );
          if (event) ctx.api.emit(event);
          break;
        }
        case 'slice_ready':
          ctx.state.sliceReady = {
            ...(ctx.state.sliceReady ?? {}),
            [e.sliceSeq]: e.repos,
          };
          // Its PRs open while the run builds (run-retry PRD §7.8); `ready` comes with its `passed`.
          ctx.api.emit({
            type: 'slice_ready',
            sliceSeq: e.sliceSeq,
            repos: e.repos,
          });
          break;
        case 'slice_state': {
          ctx.state.sliceStates = {
            ...(ctx.state.sliceStates ?? {}),
            [e.sliceSeq]: e.record,
          };
          ctx.api.emit({
            type: 'slice_state',
            sliceSeq: e.sliceSeq,
            state: e.record.state,
            ...(e.record.reason
              ? { reason: redact(e.record.reason, ctx.secrets) }
              : {}),
          });
          if (['running', 'passed', 'failed'].includes(e.record.state))
            progress(ctx, sliceProgress(ctx, e.sliceSeq, e.record.state));
          // Each slice's state and branch heads are in the checkpoint (a recovery doesn't rebuild ended slices).
          if (e.record.state !== 'testing') checkpointNow();
          break;
        }
        case 'metric':
          // Run metrics go out as they are; they never hold up the run.
          ctx.api.emit(e.event);
          break;
        case 'transcript_line':
          await transcripts.append(e.engineTaskId, e.line);
          break;
        case 'escalation':
          await onEscalation(ctx, e);
          break;
        case 'idle':
          // Nothing runs and what's left is blocked. The server pauses only when a question is open;
          // a question opened later emits `idle` again (`askQuestion`, the escalation handler).
          ctx.state.engineIdle = true;
          ctx.api.emit({ type: 'idle' });
          break;
        case 'ai_unavailable': {
          // The AI provider stayed unavailable (`ai_unavailable` went out): everything stops, and
          // the server ends the run through its cancel path. No `finished`, and the tasks stay
          // as they are until the `cancel` comes, which publishes the merged work as usual.
          activity.flushAll();
          ctx.state.engineIdle = false;
          ctx.state.aiUnavailable = true;
          log.warn('gave up waiting for the AI provider, stopping every task');
          await handle.hardStop();
          await checkpoint;
          for (const id of transcripts.dirtyTasks())
            await transcripts.upload(id);
          await ctx.api.flush();
          await untilStopped(ctx);
          reportNotDone(ctx);
          await ctx.api.flush();
          return;
        }
        case 'finished': {
          activity.flushAll();
          ctx.state.engineIdle = false;
          ctx.state.notDone = [...e.notDone];
          recordTestPlan(ctx, e);
          if (ctx.state.stopReason) reportNotDone(ctx);
          await checkpoint;
          for (const id of transcripts.dirtyTasks())
            await transcripts.upload(id);
          log.info('the engine finished', { notDone: e.notDone.length });
          progress(
            ctx,
            e.notDone.length === 0
              ? 'The agents finished every task'
              : `The agents stopped with ${e.notDone.length} ${e.notDone.length === 1 ? 'task' : 'tasks'} not done`,
          );
          await ctx.api.flush();
          return;
        }
      }
    }
    throw new Error('The engine stopped without finishing');
  } finally {
    clearInterval(timer);
    clearInterval(checkpointTimer);
    activity.flushAll();
  }
}

/** How often the run phase looks for the stop that ends a run stopped for the AI provider. */
const STOP_POLL_MS = 1_000;

/** Resolves once a `cancel` or `hard_stop` came (the command loop keeps polling meanwhile). */
export async function untilStopped(ctx: RunnerContext): Promise<void> {
  while (!ctx.state.stopReason)
    await new Promise((r) => setTimeout(r, STOP_POLL_MS));
}

type StartOptions = Parameters<EngineAdapter['start']>[0];

/**
 * The engine's start options for some of the run's tasks and cases, with each repo at
 * `dirOf(fullName)` (the run's clone, or a slice's worktree).
 */
export function engineStartOptions(
  ctx: RunnerContext,
  opts: {
    tasks: PlannedTask[];
    cases: PlannedTestCase[];
    dirOf: (fullName: string) => string;
    workdir: string;
    concurrency: number;
    concurrencyByRepo?: Map<string, number>;
    /** Gives each task its number in the whole plan (a slice's engine run has only some). */
    numbered?: boolean;
    /** The spec for the engine instead of the run's PRD (a slice's excerpt, R8). */
    prd?: string;
    /** A restart's merged and dropped tasks, when they differ from `ctx.state.tasks` (events lag). */
    doneTasks?: string[];
    droppedTasks?: string[];
  },
): StartOptions {
  const fullNameOf = (runRepoId: string) => {
    const repo = ctx.config.repos.find((r) => r.runRepoId === runRepoId);
    if (!repo) throw new Error(`Task in an unknown repo ${runRepoId}`);
    return repo.fullName;
  };
  // A slice sandbox holds only its slice's tasks: they keep the numbers they have in the whole run.
  const num = new Map(
    [...ctx.state.tasks.entries()].map(([id, t], i) => [id, t.num ?? i + 1]),
  );
  return {
    tasks: opts.tasks.map((t) => ({
      engineTaskId: t.engineTaskId,
      runRepoId: t.runRepoId,
      title: t.title,
      spec: t.spec,
      dependsOn: t.dependsOn,
      repoDir: opts.dirOf(fullNameOf(t.runRepoId)),
      ...(opts.numbered && num.has(t.engineTaskId)
        ? { num: num.get(t.engineTaskId)! }
        : {}),
    })),
    concurrency: opts.concurrency,
    ...(opts.concurrencyByRepo
      ? { concurrencyByRepo: opts.concurrencyByRepo }
      : {}),
    workdir: opts.workdir,
    // A recovery: the engine picks up its earlier run, so merged work is kept and the final
    // review covers all of it.
    resume: Boolean(ctx.config.restore),
    // Merged before a recovery: kept. Every other task starts from the beginning.
    doneTasks:
      opts.doneTasks ??
      opts.tasks
        .filter((t) => ctx.state.tasks.get(t.engineTaskId)?.state === 'merged')
        .map((t) => t.engineTaskId),
    droppedTasks:
      opts.droppedTasks ??
      opts.tasks
        .filter((t) => ctx.state.tasks.get(t.engineTaskId)?.state === 'dropped')
        .map((t) => t.engineTaskId),
    scenario: ctx.scenario,
    prd: opts.prd ?? ctx.config.prd,
    // A case for a repo the run doesn't have is left out rather than failing the run.
    testCases: opts.cases.flatMap(({ runRepoId, slice, ...c }) => {
      const repo =
        runRepoId === null
          ? null
          : ctx.config.repos.find((r) => r.runRepoId === runRepoId);
      if (repo === undefined) {
        log.warn('a test case names a repo the run doesn’t have, left out', {
          case: c.id,
        });
        return [];
      }
      return [
        {
          ...c,
          steps: [...c.steps],
          repoDir: repo === null ? null : opts.dirOf(repo.fullName),
          ...(slice !== undefined ? { slice } : {}),
        },
      ];
    }),
    // Each repo's reviewers snapshot, for the engine's first start.
    reviewers: new Map(
      ctx.config.repos.flatMap((r) =>
        r.reviewers != null ? [[opts.dirOf(r.fullName), r.reviewers] as const] : [],
      ),
    ),
    // The engine's validation gate runs each repo's checks.
    setups: new Map(
      ctx.config.repos.flatMap((r) => {
        const setup = setupOf(ctx, r);
        if (!setup) return [];
        // The same environment setup and wrap-up run the checks in.
        const env: Record<string, string> = {
          ...toolchainEnvOf(ctx, r),
          ...setup.spec.env,
          ...r.secrets,
          CI: 'true',
        };
        return [
          [
            opts.dirOf(r.fullName),
            {
              spec: setup.spec,
              baselineFailures: setup.baselineFailures,
              env,
            },
          ] as const,
        ];
      }),
    ),
  };
}

/**
 * A sliced run's scheduler (`slices.ts`): each slice's engine run gets the slice's tasks, its
 * worktrees and its test cases (own and ancestors'), in its own folder `slices/s<seq>`.
 */
function sliceScheduler(
  ctx: RunnerContext,
  engine: EngineAdapter,
  only?: number,
): SliceScheduler {
  const all = ctx.state.slices ?? [];
  // One slice (`build_slice`): it and its ancestors, which passed before it was sent.
  const lineage = only === undefined ? null : new Set([only, ...ancestorsOf(all, only)]);
  const slices = lineage ? all.filter((s) => lineage.has(s.seq)) : all;
  const saved = new Map(
    Object.entries(ctx.state.sliceStates ?? {}).map(([seq, r]) => [Number(seq), r]),
  );
  if (only !== undefined)
    for (const s of slices)
      if (s.seq !== only && saved.get(s.seq)?.state !== 'passed')
        saved.set(s.seq, { state: 'passed', ready: true });
  const fullNameOf = (runRepoId: string) =>
    ctx.config.repos.find((r) => r.runRepoId === runRepoId)?.fullName;
  return new SliceScheduler({
    slices,
    agentsAtOnce: ctx.config.limits.agentsAtOnce,
    // A recovery keeps every ended slice.
    records: saved,
    tasks: ctx.state.tasks,
    cases: ctx.state.testCases ?? [],
    workdir: ctx.workdir,
    launch: async (slice, shares) => {
      await prepareSliceWorktrees(ctx, slices, slice.seq);
      const dirOf = (fullName: string) =>
        sliceRepoDir(ctx, slice.seq, fullName);
      const byDir = new Map(
        [...shares].flatMap(([runRepoId, n]) => {
          const name = fullNameOf(runRepoId);
          return name ? [[dirOf(name), n] as const] : [];
        }),
      );
      // Each restart reads the tasks again: an escalation may have added or changed some.
      const sliceTasks = () =>
        [...ctx.state.tasks.values()].filter((t) => t.sliceSeq === slice.seq);
      const restarting = new RestartingEngine(
        (retry) =>
          engine.start(
            engineStartOptions(ctx, {
              tasks: withNotes(sliceTasks(), retry),
              cases: sliceCases(ctx.state.testCases ?? [], slices, slice.seq),
              dirOf,
              workdir: sliceDir(ctx, slice.seq),
              concurrency: [...shares.values()].reduce((a, b) => a + b, 0),
              concurrencyByRepo: byDir,
              numbered: true,
              prd: sliceSpec(ctx.config.prd, slice.prdExcerpt),
              ...retryStates(retry),
            }),
          ),
        initialTasks(sliceTasks()),
        aiWaitOf(ctx),
      );
      await restarting.begin();
      return restarting;
    },
    runRepoOf: (seq, dir) =>
      ctx.config.repos.find((r) => sliceRepoDir(ctx, seq, r.fullName) === dir)
        ?.runRepoId ?? null,
    dirOf: (seq, runRepoId) => {
      const name = fullNameOf(runRepoId) ?? runRepoId;
      return seq === null ? repoDir(ctx, name) : sliceRepoDir(ctx, seq, name);
    },
    heads: (slice) => sliceHeads(ctx, slice),
    // A passed slice's branches are finished and bundled before its `passed` (run-retry PRD §7.8).
    ready: (slice) => prepareSlice(ctx, slices, slice.seq),
  });
}

/** The tasks of an engine run, each with its earlier failures added to its spec on a restart. */
function withNotes(tasks: PlannedTask[], retry: Retry | null): PlannedTask[] {
  if (!retry) return tasks;
  return tasks.map((t) => {
    const note = retry.notes.get(t.engineTaskId);
    return note ? { ...t, spec: `${t.spec.trimEnd()}\n\n${note}\n` } : t;
  });
}

/** A restart's merged and dropped tasks as the scheduler saw them. */
function retryStates(retry: Retry | null): {
  doneTasks?: string[];
  droppedTasks?: string[];
} {
  return retry ? { doneTasks: retry.done, droppedTasks: retry.dropped } : {};
}

function initialTasks(
  tasks: (PlannedTask & { state?: TaskState; attempt?: number })[],
): { id: string; state: TaskState; attempt?: number }[] {
  return tasks.map((t) => ({
    id: t.engineTaskId,
    state: t.state ?? 'not_started',
    ...(t.attempt !== undefined ? { attempt: t.attempt } : {}),
  }));
}

function sliceProgress(
  ctx: RunnerContext,
  seq: number,
  state: string,
): string {
  const title = ctx.state.slices?.find((s) => s.seq === seq)?.title;
  const name = plainRun(ctx)
    ? 'The build'
    : title
      ? `Slice ${seq} (${title})`
      : `Slice ${seq}`;
  if (state === 'running') return `${name} started`;
  if (state === 'passed') return `${name} passed`;
  return `${name} didn't finish`;
}

/**
 * Keeps the engine's test-plan verdicts (PRD §7.4) for `finished`, with each case's repo by full
 * name (`joint` for a joint case), and the repos an open `must` failure left not done.
 */
export function recordTestPlan(
  ctx: RunnerContext,
  e: Extract<EngineEvent, { type: 'finished' }>,
): void {
  const byDir = new Map(
    ctx.config.repos.map((r) => [repoDir(ctx, r.fullName), r]),
  );
  if (e.testPlan) {
    const sliceOf = new Map((ctx.state.testCases ?? []).map((c) => [c.id, c.slice]));
    const cases: TestPlanResult['cases'] = e.testPlan.map((c) => ({
      id: c.id,
      title: redact(c.title, ctx.secrets),
      repo:
        c.repoDir === null
          ? JOINT_REPO
          : (byDir.get(c.repoDir)?.fullName ?? JOINT_REPO),
      verdict: c.verdict,
      ...(sliceOf.get(c.id) !== undefined ? { slice: sliceOf.get(c.id)! } : {}),
      ...(c.note ? { note: redact(c.note, ctx.secrets) } : {}),
    }));
    ctx.state.testPlan = testPlanResult(cases);
    log.info('the test plan’s verdicts', {
      passed: ctx.state.testPlan.passed,
      failed: ctx.state.testPlan.failed,
      blocked: ctx.state.testPlan.blocked,
    });
  }
  const notDoneRepos = (e.notDoneRepos ?? []).flatMap((n) => {
    const repo = byDir.get(n.repoDir);
    return repo
      ? [
          {
            runRepoId: repo.runRepoId,
            fullName: repo.fullName,
            reason: redact(n.reason, ctx.secrets),
          },
        ]
      : [];
  });
  if (notDoneRepos.length > 0) {
    ctx.state.notDoneRepos = notDoneRepos.map(({ runRepoId, reason }) => ({
      runRepoId,
      reason,
    }));
    for (const n of notDoneRepos)
      progress(
        ctx,
        `A test case still fails in ${n.fullName}, so it isn’t done`,
      );
  }
}

/** Every string inside `value` (keys left as they are) with the secrets hidden. */
export function redactDeep(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') return redact(value, secrets);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, redactDeep(v, secrets)]),
    );
  }
  return value;
}

/**
 * The `engine_graph` event for a repo's graph, or `null` when the server would refuse it (not its
 * shape, or over `MAX_ENGINE_GRAPH_BYTES`): an event it refuses fails its whole batch, so such a
 * graph is left out (the one shown before stays) rather than sent.
 */
export function engineGraphEvent(
  runRepoId: string,
  graph: unknown,
  sliceSeq?: number,
): Extract<RunnerEvent, { type: 'engine_graph' }> | null {
  const parsed = EngineGraph.safeParse(graph);
  if (!parsed.success) {
    log.warn('the engine’s graph isn’t in the expected shape, not sent', {
      runRepoId,
    });
    return null;
  }
  const event = {
    type: 'engine_graph' as const,
    runRepoId,
    graph: parsed.data,
    ...(sliceSeq !== undefined ? { sliceSeq } : {}),
  };
  const bytes = Buffer.byteLength(JSON.stringify(event));
  if (bytes > MAX_ENGINE_GRAPH_BYTES) {
    log.warn('the engine’s graph is too large to send', { runRepoId, bytes });
    return null;
  }
  return event;
}

const ENDED: string[] = ['merged', 'dropped', 'not_done'];

/** After a hard stop: every task that isn't merged, dropped or already `not_done` is reported `not_done`. */
export function reportNotDone(ctx: RunnerContext): void {
  for (const task of ctx.state.tasks.values()) {
    if (ENDED.includes(task.state)) continue;
    task.state = 'not_done';
    ctx.api.emit({
      type: 'task_state',
      engineTaskId: task.engineTaskId,
      state: 'not_done',
      summary: null,
    });
  }
  const notDone = [...ctx.state.tasks.values()]
    .filter((t) => t.state === 'not_done')
    .map((t) => t.engineTaskId);
  ctx.state.notDone = [...new Set([...ctx.state.notDone, ...notDone])];
}
