import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  FinishedSliceRepo,
  PlannedSlice,
  RunnerRepoConfig,
  SliceState,
  TaskState,
} from '@graph-execution-cloud/contracts';
import type { PlannedTestCase } from '../agents/types.js';
import type { RunnerContext } from '../context.js';
import { AsyncQueue } from '../engine/queue.js';
import { splitAgents } from '../engine/share.js';
import { firstFailure, failureReason } from '../engine/test-verdicts.js';
import type {
  EngineCaseResult,
  EngineEvent,
  EngineHandle,
  Resolution,
  SliceRecord,
} from '../engine/types.js';
import { OursError, ReportedError } from '../errors.js';
import { git } from '../git.js';
import { log } from '../log.js';
import { repoDir } from '../repos.js';

/**
 * The slice scheduler of a sliced run (stacked-slices PRD §7.5).
 *
 * - A slice is **ready** when it is pending and has no parent, or its parent `passed`.
 * - A ready slice gets one engine run (`launch`), covering every repo it touches, each in its own
 *   worktree on the slice branch (`prepareSliceWorktrees`). Its task folder holds only its tasks;
 *   its test plan its own cases and its ancestors' (`sliceCases`).
 * - The plan's agents at once are split across every live engine run (slice × repo), at least 1
 *   each (`planStarts`); ready slices start in `seq` order while agents are free, the rest wait.
 *   A live run keeps the agents it started with; a slice that ends frees its agents.
 * - A slice ends `passed` when every task merged and no `must` case failed, else `failed`, and then
 *   every descendant is `skipped` (`Slice <n> didn't finish.`). Independent slices go on.
 *
 * `SliceScheduler` is itself an `EngineHandle`: the run phase reads its events as it reads one
 * engine's (with `slice_state` events added, and each `engine_graph` tagged with its slice), and
 * gets one `finished` once no slice runs and none can start.
 */

export const sliceDidntFinish = (seq: number) => `Slice ${seq} didn't finish.`;
const STOPPED_BEFORE = 'The run stopped before the slice started.';

const DONE: SliceState[] = ['passed', 'failed', 'skipped'];
const TERMINAL_TASK: TaskState[] = ['merged', 'dropped', 'not_done'];

/** A slice's engine run folder: `<workdir>/slices/s<seq>` (its engine state, task folder, project). */
export const sliceDir = (ctx: Pick<RunnerContext, 'workdir'>, seq: number) =>
  join(ctx.workdir, 'slices', `s${seq}`);

/** A slice's worktree of a repo: `<workdir>/slices/s<seq>/repos/<owner>/<repo>`. */
export function sliceRepoDir(
  ctx: Pick<RunnerContext, 'workdir'>,
  seq: number,
  fullName: string,
): string {
  const main = repoDir(ctx, fullName);
  const rel = main.slice(join(ctx.workdir, 'repos').length);
  return join(sliceDir(ctx, seq), 'repos', rel);
}

/** A slice's branch in a repo: `<run branch>-s<seq>` (`gx/<run-id>-s<seq>`, stacked-slices PRD §4). */
export const sliceBranch = (repo: Pick<RunnerRepoConfig, 'headBranch'>, seq: number) =>
  `${repo.headBranch}-s${seq}`;

/** The slice's ancestors, nearest first. */
export function ancestorsOf(slices: PlannedSlice[], seq: number): number[] {
  const bySeq = new Map(slices.map((s) => [s.seq, s]));
  const out: number[] = [];
  let at = bySeq.get(seq)?.parentSeq ?? null;
  while (at !== null && !out.includes(at)) {
    out.push(at);
    at = bySeq.get(at)?.parentSeq ?? null;
  }
  return out;
}

/** Every slice below `seq` (children, their children, …), in `seq` order. */
export function descendantsOf(slices: PlannedSlice[], seq: number): number[] {
  return slices
    .filter((s) => ancestorsOf(slices, s.seq).includes(seq))
    .map((s) => s.seq)
    .sort((a, b) => a - b);
}

/** The pending slices whose parent is none or `passed`, in `seq` order. */
export function readySlices(
  slices: PlannedSlice[],
  states: Map<number, SliceState>,
): PlannedSlice[] {
  return slices
    .filter(
      (s) =>
        (states.get(s.seq) ?? 'pending') === 'pending' &&
        (s.parentSeq === null || states.get(s.parentSeq) === 'passed'),
    )
    .sort((a, b) => a.seq - b.seq);
}

/**
 * Which ready slices start now, and each one's agents per repo (in `repos` order): slices are
 * taken in `seq` order while their repos fit in the `free` agents, then the free agents are split
 * across the taken slice repos, at least 1 each. With nothing live a slice with more repos than
 * agents still starts (1 agent per repo), so the run never waits on itself.
 */
export function planStarts(
  ready: { seq: number; repos: string[] }[],
  free: number,
  anyLive: boolean,
): { seq: number; shares: Map<string, number> }[] {
  const taken: { seq: number; repos: string[] }[] = [];
  let count = 0;
  for (const s of [...ready].sort((a, b) => a.seq - b.seq)) {
    const n = Math.max(1, s.repos.length);
    if (count + n > free) {
      if (taken.length === 0 && !anyLive) {
        taken.push(s);
        count += n;
      }
      break;
    }
    taken.push(s);
    count += n;
  }
  const shares = splitAgents(Math.max(free, count), count);
  let i = 0;
  return taken.map((s) => ({
    seq: s.seq,
    shares: new Map(
      (s.repos.length ? s.repos : ['']).map((r) => [r, shares[i++]!]),
    ),
  }));
}

/**
 * The test cases of a slice's engine run: its own and every ancestor's, for the repos the slice
 * touches, plus their joint cases (the joint test phase checks those the same way).
 */
export function sliceCases(
  cases: PlannedTestCase[],
  slices: PlannedSlice[],
  seq: number,
): PlannedTestCase[] {
  const slice = slices.find((s) => s.seq === seq);
  if (!slice) return [];
  const lineage = new Set([seq, ...ancestorsOf(slices, seq)]);
  return cases.filter(
    (c) =>
      c.slice !== undefined &&
      lineage.has(c.slice) &&
      (c.runRepoId === null || slice.repos.includes(c.runRepoId)),
  );
}

/**
 * Makes the slice's worktree of each repo it touches, on its branch, from the head of the branch
 * it stacks on in the sandbox: the nearest ancestor slice that touches the repo (it `passed`, so
 * its branch is final), else the run's base commit. A worktree that is there already (a recovery)
 * is kept, after `git worktree repair` points it at its repo again (the work folder may have moved).
 */
export async function prepareSliceWorktrees(
  ctx: RunnerContext,
  slices: PlannedSlice[],
  seq: number,
): Promise<void> {
  const slice = slices.find((s) => s.seq === seq)!;
  for (const runRepoId of slice.repos) {
    const repo = ctx.config.repos.find((r) => r.runRepoId === runRepoId);
    if (!repo) throw new Error(`Slice ${seq} names an unknown repo ${runRepoId}`);
    const main = repoDir(ctx, repo.fullName);
    const dir = sliceRepoDir(ctx, seq, repo.fullName);
    if (existsSync(join(dir, '.git'))) {
      await git(['worktree', 'repair', dir], { cwd: main }).catch((err) =>
        log.warn('git worktree repair failed', { dir, error: String(err) }),
      );
      try {
        await git(['rev-parse', '--git-dir'], { cwd: dir });
        continue;
      } catch {
        log.warn('a slice worktree is broken, making it again', { seq, dir });
      }
    }
    const base = ancestorsOf(slices, seq).find((a) =>
      slices.find((s) => s.seq === a)?.repos.includes(runRepoId),
    );
    let start = base === undefined ? repo.baseSha : sliceBranch(repo, base);
    // A replacement sandbox restored this slice's own branch (`sliceRestorePhase`): it goes on from there.
    const own = sliceBranch(repo, seq);
    if (
      await git(['rev-parse', '--verify', '--quiet', `refs/heads/${own}`], {
        cwd: main,
      }).then(
        () => true,
        () => false,
      )
    )
      start = own;
    await mkdir(dirname(dir), { recursive: true });
    await git(['worktree', 'prune'], { cwd: main }).catch(() => undefined);
    await git(
      ['worktree', 'add', '--quiet', '-B', sliceBranch(repo, seq), dir, start],
      { cwd: main, secrets: ctx.secrets },
    );
    log.info('slice worktree ready', {
      slice: seq,
      repo: repo.fullName,
      branch: sliceBranch(repo, seq),
      from: base === undefined ? 'base' : `slice ${base}`,
    });
  }
}

/** The head commit of each of the slice's branches (run repo id → sha). */
export async function sliceHeads(
  ctx: RunnerContext,
  slice: PlannedSlice,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const runRepoId of slice.repos) {
    const repo = ctx.config.repos.find((r) => r.runRepoId === runRepoId);
    if (!repo) continue;
    try {
      out[runRepoId] = (
        await git(['rev-parse', sliceBranch(repo, slice.seq)], {
          cwd: repoDir(ctx, repo.fullName),
        })
      ).trim();
    } catch {
      // No branch (the slice never started there).
    }
  }
  return out;
}

export interface SliceSchedulerDeps {
  slices: PlannedSlice[];
  agentsAtOnce: number;
  /** The slices' records so far (restored from a checkpoint), by seq. */
  records?: Map<number, SliceRecord>;
  /** The run's tasks (the run phase's `ctx.state.tasks`), for each slice's tasks and their states. */
  tasks: Map<string, { state: TaskState; sliceSeq?: number }>;
  /** The run's test cases (for `finished.testPlan`). */
  cases: PlannedTestCase[];
  /** Starts the slice's engine run with these agents per run repo id. */
  launch(slice: PlannedSlice, shares: Map<string, number>): Promise<EngineHandle>;
  /** The run repo id of a repo dir of the slice's engine run (its worktree), or null. */
  runRepoOf(seq: number, dir: string): string | null;
  /** A run repo's dir in a slice's engine run (`seq`), or the run's own (`null`, for `finished`). */
  dirOf(seq: number | null, runRepoId: string): string;
  /** The slice's branch heads once it ended. */
  heads?(slice: PlannedSlice): Promise<Record<string, string>>;
  /**
   * Finishes and bundles a slice that passed, before its `passed` state (run-retry PRD §7.8):
   * returns its repos' results (empty when it changed nothing).
   */
  ready?: (slice: PlannedSlice) => Promise<FinishedSliceRepo[]>;
  workdir: string;
}

interface LiveSlice {
  handle: EngineHandle;
  agents: number;
  idle: boolean;
}

export class SliceScheduler implements EngineHandle {
  readonly events = new AsyncQueue<EngineEvent>();
  private readonly records = new Map<number, SliceRecord>();
  private readonly live = new Map<number, LiveSlice>();
  /** Escalation id → the slice whose engine run raised it. */
  private readonly escalations = new Map<string, number>();
  private stopping: 'hard' | null = null;
  private finished = false;
  /** A slice's engine run gave up waiting for the AI provider: everything stops, no `finished`. */
  private aiUnavailable = false;
  private idleSent = false;
  /** Scheduling steps run one at a time. */
  private chain: Promise<void> = Promise.resolve();
  /**
   * The tasks' states as the engine runs report them. Its own copy: the run phase reads the
   * events later and sets `deps.tasks` as it goes, so those lag behind.
   */
  private readonly tasks = new Map<string, { state: TaskState; sliceSeq?: number }>();

  constructor(private readonly deps: SliceSchedulerDeps) {
    for (const [id, t] of deps.tasks)
      this.tasks.set(id, {
        state: t.state,
        ...(t.sliceSeq !== undefined ? { sliceSeq: t.sliceSeq } : {}),
      });
    for (const s of deps.slices) {
      const saved = deps.records?.get(s.seq);
      // A slice that was running when the sandbox died runs again (its engine run resumes).
      this.records.set(
        s.seq,
        saved && DONE.includes(saved.state)
          ? { ...saved }
          : { state: 'pending' },
      );
    }
    // A slice below a failed or skipped one never runs (a checkpoint taken between the two).
    for (const s of deps.slices) {
      const failedAbove = ancestorsOf(deps.slices, s.seq).find((a) =>
        ['failed', 'skipped'].includes(this.records.get(a)!.state),
      );
      if (failedAbove !== undefined && this.records.get(s.seq)!.state === 'pending') {
        const root = this.failedRoot(failedAbove);
        this.records.set(s.seq, { state: 'skipped', reason: sliceDidntFinish(root) });
      }
    }
  }

  /** The slice whose failure skipped `seq`: itself when it failed, else the one named above it. */
  private failedRoot(seq: number): number {
    const rec = this.records.get(seq)!;
    if (rec.state === 'failed') return seq;
    const m = /^Slice (\d+) /.exec(rec.reason ?? '');
    return m ? Number(m[1]) : seq;
  }

  /** The slices' current states. */
  states(): Map<number, SliceState> {
    return new Map([...this.records].map(([seq, r]) => [seq, r.state]));
  }

  /** The agents each live slice's engine run started with, by seq. */
  liveAgents(): Map<number, number> {
    return new Map([...this.live].map(([seq, l]) => [seq, l.agents]));
  }

  begin(): void {
    this.step();
  }

  snapshotDir(): string {
    return this.deps.workdir;
  }

  /* ---------------- Control ---------------- */

  async resolve(escalationId: string, r: Resolution): Promise<void> {
    const seq = this.escalations.get(escalationId);
    const slice = seq === undefined ? undefined : this.live.get(seq);
    if (seq === undefined || !slice)
      throw new Error(`Unknown escalation ${escalationId}`);
    this.escalations.delete(escalationId);
    let resolution = r;
    if (r.kind === 'change') {
      // An added task belongs to the escalated task's slice and runs in that slice's worktree.
      resolution = {
        kind: 'change',
        planChanges: r.planChanges.map((c) => {
          if (c.op !== 'add') return c;
          const task = this.deps.tasks.get(c.task.engineTaskId);
          if (task && task.sliceSeq === undefined) task.sliceSeq = seq;
          if (!this.tasks.has(c.task.engineTaskId))
            this.tasks.set(c.task.engineTaskId, { state: 'not_started', sliceSeq: seq });
          return {
            ...c,
            task: {
              ...c.task,
              ...(c.task.runRepoId
                ? { repoDir: this.deps.dirOf(seq, c.task.runRepoId) }
                : {}),
            },
          };
        }),
      };
    }
    await slice.handle.resolve(escalationId, resolution);
  }

  async hardStop(): Promise<void> {
    if (this.stopping === 'hard') return;
    this.stopping = 'hard';
    await Promise.all([...this.live.values()].map((l) => l.handle.hardStop()));
    this.step();
  }

  /* ---------------- Scheduling ---------------- */

  private step(): void {
    this.chain = this.chain
      .then(() => this.schedule())
      .catch((err) => this.fail(err, 'scheduling'));
  }

  /**
   * A scheduler error is an `OursError`, never swallowed: the run phase's reader throws it, which
   * reports it and ends the phase.
   */
  private fail(err: unknown, what: string): void {
    log.error('the slice scheduler failed', { what, error: String(err) });
    if (this.finished) return;
    this.finished = true;
    this.events.fail(
      err instanceof ReportedError
        ? err
        : new OursError(
            `The slice scheduler failed (${what}): ${err instanceof Error ? err.message : String(err)}`,
            'slice_scheduler',
            { cause: err },
          ),
    );
  }

  private setState(seq: number, rec: SliceRecord): void {
    this.records.set(seq, rec);
    this.idleSent = false;
    log.info('slice state', { slice: seq, state: rec.state, ...(rec.reason ? { reason: rec.reason } : {}) });
    this.events.push({ type: 'slice_state', sliceSeq: seq, record: { ...rec } });
  }

  private async schedule(): Promise<void> {
    if (this.finished) return;
    if (!this.stopping) {
      const used = [...this.live.values()].reduce((n, l) => n + l.agents, 0);
      const free = Math.max(0, this.deps.agentsAtOnce - used);
      const ready = readySlices(this.deps.slices, this.states());
      const starts = planStarts(
        ready.map((s) => ({ seq: s.seq, repos: s.repos })),
        free,
        this.live.size > 0,
      );
      for (const { seq, shares } of starts) await this.startSlice(seq, shares);
    }
    if (this.live.size === 0) {
      const ready = this.stopping ? [] : readySlices(this.deps.slices, this.states());
      if (ready.length === 0) this.finish();
      else this.step();
      return;
    }
    this.maybeIdle();
  }

  private async startSlice(seq: number, shares: Map<string, number>): Promise<void> {
    const slice = this.deps.slices.find((s) => s.seq === seq)!;
    const agents = [...shares.values()].reduce((a, b) => a + b, 0);
    this.setState(seq, { state: 'running' });
    let handle: EngineHandle;
    try {
      handle = await this.deps.launch(slice, shares);
    } catch (err) {
      this.fail(err, `starting slice ${seq}'s engine run`);
      return;
    }
    const live: LiveSlice = { handle, agents, idle: false };
    this.live.set(seq, live);
    log.info('slice started', { slice: seq, agents, shares: Object.fromEntries(shares) });
    if (this.stopping === 'hard') void handle.hardStop();
    void this.forward(seq, live);
  }

  private async forward(seq: number, live: LiveSlice): Promise<void> {
    let finished: Extract<EngineEvent, { type: 'finished' }> | null = null;
    try {
      for await (const e of live.handle.events) {
        if (e.type === 'finished') {
          finished = e;
          break;
        }
        this.onChildEvent(seq, live, e);
      }
    } catch (err) {
      // The slice's engine run failed with an error of its own (an `OursError`): the run goes with it.
      this.chain = this.chain.then(() => this.fail(err, `slice ${seq}'s engine run`));
      return;
    }
    this.chain = this.chain
      .then(() => this.onChildFinished(seq, finished))
      .catch((err) => this.fail(err, `ending slice ${seq}`));
    this.step();
  }

  private onChildEvent(seq: number, live: LiveSlice, e: EngineEvent): void {
    switch (e.type) {
      case 'ai_unavailable':
        // Passed up once; every slice stops, and the run ends without a `finished`.
        if (this.aiUnavailable) return;
        this.aiUnavailable = true;
        log.warn('a slice gave up waiting for the AI provider, stopping every slice', { slice: seq });
        this.events.push(e);
        void this.hardStop();
        return;
      case 'idle':
        live.idle = true;
        this.maybeIdle();
        return;
      case 'engine_graph':
      case 'review_results':
        this.events.push({ ...e, sliceSeq: seq });
        return;
      case 'metric':
        this.events.push({ type: 'metric', event: { ...e.event, sliceSeq: seq } });
        return;
      case 'escalation':
        this.escalations.set(e.escalationId, seq);
        live.idle = false;
        this.idleSent = false;
        this.events.push(e);
        return;
      case 'task_state': {
        live.idle = false;
        this.idleSent = false;
        const task = this.tasks.get(e.engineTaskId);
        if (task) {
          task.state = e.state;
          if (task.sliceSeq === undefined) task.sliceSeq = seq;
        } else this.tasks.set(e.engineTaskId, { state: e.state, sliceSeq: seq });
        this.events.push(e);
        // A restarted task runs again: the slice builds again.
        if (e.state === 'running' && this.records.get(seq)!.state === 'testing')
          this.setState(seq, { state: 'running' });
        // Every task ended with some merged: the engine reviews and tests the slice now.
        const own = this.tasksOf(seq);
        if (
          !this.stopping &&
          this.records.get(seq)!.state === 'running' &&
          own.length > 0 &&
          own.every((t) => TERMINAL_TASK.includes(t.state)) &&
          own.some((t) => t.state === 'merged')
        )
          this.setState(seq, { state: 'testing' });
        return;
      }
      default:
        this.events.push(e);
    }
  }

  private tasksOf(seq: number) {
    return [...this.tasks.values()].filter((t) => t.sliceSeq === seq);
  }

  /** Sends `idle` when every live engine run is idle (nothing runs, everything left is blocked). */
  private maybeIdle(): void {
    if (this.idleSent || this.live.size === 0) return;
    if ([...this.live.values()].every((l) => l.idle)) {
      this.idleSent = true;
      this.events.push({ type: 'idle' });
    }
  }

  private async onChildFinished(
    seq: number,
    e: Extract<EngineEvent, { type: 'finished' }> | null,
  ): Promise<void> {
    this.live.delete(seq);
    for (const [id, s] of this.escalations) if (s === seq) this.escalations.delete(id);
    // Stopped for the AI provider, or by a hard stop (a cancel): the slice didn't end, whatever the
    // aborted engine run reported (its live test cut short leaves cases blocked, not failed). It
    // stays open, so the slice job reports it not finished and a resume builds it again.
    if (this.aiUnavailable || this.stopping === 'hard') return;
    const notDone = new Set(e?.notDone ?? []);
    for (const id of notDone) {
      const t = this.tasks.get(id);
      if (t && !TERMINAL_TASK.includes(t.state)) t.state = 'not_done';
    }
    const own = this.tasksOf(seq);
    const results = (e?.testPlan ?? []).map(({ repoDir: dir, ...c }) => ({
      ...c,
      runRepoId: dir === null ? null : this.deps.runRepoOf(seq, dir),
    }));
    const notDoneRepos: Record<string, string> = {};
    for (const n of e?.notDoneRepos ?? []) {
      const id = this.deps.runRepoOf(seq, n.repoDir);
      if (id) notDoneRepos[id] = n.reason;
    }
    const failedCase = firstFailure(e?.testPlan ?? []);
    const unmerged = own.filter((t) => t.state !== 'merged');
    const passed =
      e !== null &&
      unmerged.length === 0 &&
      !failedCase &&
      Object.keys(notDoneRepos).length === 0;
    const reason = passed
      ? undefined
      : e === null
        ? `Slice ${seq}'s engine run stopped without finishing.`
        : unmerged.length > 0
          ? `${unmerged.length} of ${this.deps.slices.length > 1 ? `slice ${seq}'s` : 'the'} tasks ${unmerged.length === 1 ? "isn't" : "aren't"} done.`
          : failedCase
            ? failureReason(failedCase)
            : Object.values(notDoneRepos)[0];
    // A passed slice's branches are finished and bundled first, so its PRs open while the run
    // builds and its children start from its final branch (run-retry PRD §7.8).
    let repos: FinishedSliceRepo[] = [];
    let prepareFailure: string | undefined;
    if (passed) {
      try {
        repos = await this.prepare(seq);
      } catch (err) {
        // Only this slice is lost (as ours): its children are skipped, the others go on.
        if (err instanceof ReportedError || !(err instanceof OursError)) throw err;
        prepareFailure = err.message;
        log.error('a passed slice could not be finished, failing it', {
          slice: seq,
          error: err.message,
        });
      }
    }
    const ok = passed && prepareFailure === undefined;
    if (ok) this.events.push({ type: 'slice_ready', sliceSeq: seq, repos });
    await this.endSlice(seq, {
      state: ok ? 'passed' : 'failed',
      ...(prepareFailure ? { reason: prepareFailure } : reason ? { reason } : {}),
      ...(results.length ? { results } : {}),
      ...(Object.keys(notDoneRepos).length ? { notDoneRepos } : {}),
      ...(ok ? { ready: true } : {}),
    });
  }

  /**
   * The `ready` hook's results for a passed slice. A failure (a conflict the resolver couldn't
   * fix, a bundle that couldn't be made) is an `OursError`: the slice fails as ours.
   */
  private async prepare(seq: number): Promise<FinishedSliceRepo[]> {
    const slice = this.deps.slices.find((s) => s.seq === seq)!;
    if (!this.deps.ready) return [];
    try {
      return await this.deps.ready(slice);
    } catch (err) {
      if (err instanceof ReportedError) throw err;
      throw new OursError(
        `Slice ${seq}'s branches couldn't be bundled: ${err instanceof Error ? err.message : String(err)}`,
        `slice:${seq}`,
        { cause: err },
      );
    }
  }

  /** Records the slice's end (with its branch heads) and skips the slices below a failed one. */
  private async endSlice(seq: number, rec: SliceRecord): Promise<void> {
    const slice = this.deps.slices.find((s) => s.seq === seq)!;
    const heads = this.deps.heads ? await this.deps.heads(slice).catch(() => ({})) : {};
    this.setState(seq, { ...rec, ...(Object.keys(heads).length ? { heads } : {}) });
    if (rec.state === 'failed')
      for (const d of descendantsOf(this.deps.slices, seq))
        if (this.records.get(d)!.state === 'pending') this.skip(d, sliceDidntFinish(seq));
  }

  /** A slice that never runs: skipped, and its tasks not done. */
  private skip(seq: number, reason: string): void {
    this.setState(seq, { state: 'skipped', reason });
    for (const [id, t] of this.tasks) {
      if (t.sliceSeq !== seq || TERMINAL_TASK.includes(t.state)) continue;
      t.state = 'not_done';
      this.events.push({ type: 'task_state', engineTaskId: id, state: 'not_done' });
    }
  }

  private finish(): void {
    if (this.finished) return;
    if (this.aiUnavailable) {
      this.finished = true;
      this.events.end();
      return;
    }
    // A stop before these slices started.
    for (const s of this.deps.slices)
      if (this.records.get(s.seq)!.state === 'pending') this.skip(s.seq, STOPPED_BEFORE);
    this.finished = true;
    const notDone = [...this.tasks]
      .filter(([, t]) => t.state !== 'merged' && t.state !== 'dropped')
      .map(([id]) => id);
    this.events.push({ type: 'finished', notDone, ...this.testPlanResults() });
    this.events.end();
  }

  /**
   * The run's verdicts: each case's from its own slice's engine run (a child re-runs its
   * ancestors' cases, but they belong to the ancestor). A case whose slice never tested it is
   * `blocked`. A failed slice's open `must` failure leaves its repos not done.
   */
  private testPlanResults(): Pick<
    Extract<EngineEvent, { type: 'finished' }>,
    'testPlan' | 'notDoneRepos'
  > {
    const notDoneRepos = new Map<string, string>();
    for (const [, rec] of [...this.records].sort(([a], [b]) => a - b))
      for (const [id, reason] of Object.entries(rec.notDoneRepos ?? {}))
        if (!notDoneRepos.has(id)) notDoneRepos.set(id, reason);
    const nd = [...notDoneRepos].map(([id, reason]) => ({
      repoDir: this.deps.dirOf(null, id),
      reason,
    }));
    if (this.deps.cases.length === 0) return nd.length ? { notDoneRepos: nd } : {};
    const testPlan: EngineCaseResult[] = this.deps.cases.map((c) => {
      const rec = c.slice === undefined ? undefined : this.records.get(c.slice);
      const found = rec?.results?.find((r) => r.id === c.id);
      const repoDirOf = c.runRepoId === null ? null : this.deps.dirOf(null, c.runRepoId);
      if (found) {
        const { runRepoId: _r, ...rest } = found;
        return { ...rest, repoDir: repoDirOf };
      }
      return {
        id: c.id,
        title: c.title,
        repoDir: repoDirOf,
        verdict: 'blocked',
        note:
          rec?.state === 'skipped' && rec.reason
            ? rec.reason
            : 'The slice’s engine run ended before the live tester ran',
      };
    });
    return { testPlan, ...(nd.length ? { notDoneRepos: nd } : {}) };
  }
}
