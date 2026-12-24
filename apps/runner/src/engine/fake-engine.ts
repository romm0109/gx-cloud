import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { StepTracker } from './steps.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { EngineGraph, TaskState } from '@graph-execution-cloud/contracts';
import { uuidv7 } from 'uuidv7';
import {
  findingCase,
  scenarioEscalations,
  scenarioReviewEscalations,
  type FakeEscalation,
  type FakeScenario,
} from '../agents/scenario.js';
import { git } from '../git.js';
import { changeParentBranch } from './fake-parent-change.js';
import { AiUnavailableError } from '../agents/fake-llm.js';
import { OursError, ReportedError } from '../errors.js';
import { log } from '../log.js';
import { DECISION_HEADING } from '../questions.js';
import { AsyncQueue } from './queue.js';
import { firstFailure, failureReason } from './test-verdicts.js';
import { reviewersOfFile } from './review-results.js';
import type {
  EngineAdapter,
  EngineCaseResult,
  EngineEvent,
  EngineHandle,
  EngineTaskSpec,
  EngineTestCase,
  Resolution,
} from './types.js';

/**
 * Deterministic engine (ENGINE=fake). Runs the tasks in dependency order, at most
 * `concurrency` at once; each task writes `gx-fake/<engineTaskId>.md` and commits it on the
 * repo's current branch. Follows the PRD's `gx-fake` scenario (`taskSeconds`, `escalate`,
 * `failTask`, `failTaskAttempts`) and keeps its task states in `<workdir>/.gx-fake-engine/state.json`.
 *
 * Like the real engine it reports a graph per repo (`engine_graph`): the tasks, then the
 * pipeline of `FAKE_PIPELINE`, which runs (a step at a time) once that repo's tasks are done (one pipeline per repo).
 */

type StartOpts = Parameters<EngineAdapter['start']>[0];

interface EngineTask extends EngineTaskSpec {
  /** 1-based position in the plan (the scenario's task number). */
  num: number;
  state: TaskState;
  /** Bumped each time the task starts or is stopped; a stale worker sees it and quits. */
  run: number;
  escalatedOnce: boolean;
  /** How many times `failTask` failed it, across engine runs in this workdir (`failTaskAttempts`). */
  failedAttempts: number;
  startedAt?: number;
  endedAt?: number;
}

/**
 * The fake run's pipeline after its tasks, in order: each node starts once every node of `after`
 * is done; an empty `after` means after the leaf tasks (those no task depends on). Adding a node
 * (say `{ id: '@security', title: 'security review', after: ['@gate'] }`, and `'@security'` in the
 * fixer's `after`) is a change here only.
 */
export const FAKE_PIPELINE: readonly {
  id: string;
  title: string;
  after: readonly string[];
}[] = [
  { id: '@gate', title: 'validate', after: [] },
  { id: '@reviewer', title: 'code reviewer', after: ['@gate'] },
  { id: '@tester', title: 'live tester', after: ['@gate'] },
  { id: '@fixer', title: 'fixer', after: ['@reviewer', '@tester'] },
  { id: '@merge', title: 'result branch', after: ['@fixer'] },
];

interface PipelineNode {
  status: 'pending' | 'running' | 'done' | 'skipped';
  startedAt?: number;
  endedAt?: number;
}

/** A task's status in the graph (`NodeStatus` of `graph-execution/graph`). */
const NODE_STATUS: Record<TaskState, string> = {
  not_started: 'pending',
  running: 'running',
  validating: 'validating',
  merging: 'merging',
  merged: 'merged',
  escalated: 'escalated',
  dropped: 'dropped',
  not_done: 'not_done',
};

/** The pipeline's reviewer nodes: the scenario's review escalations come once they ran. */
const REVIEW_NODES = ['@reviewer', '@tester'];

const TERMINAL: TaskState[] = ['merged', 'dropped', 'not_done'];
const isTerminal = (s: TaskState) => TERMINAL.includes(s);

export const STATE_FILE = join('.gx-fake-engine', 'state.json');
/** The fake engine run's task folder (under its workdir): `<repo name>/<id>.json` and `test-plan.json`, like the real engine's. */
export const TASKS_DIR = join('.gx-fake-engine', 'tasks');

/**
 * The agents running at once across every live fake engine run in this process (a sliced run has
 * one per slice), and the most there ever were: tests assert the plan's agents at once holds
 * (`fakeEnginePeakAgents`); each new peak is logged (`fake engine agents at once`).
 */
const live = new Set<{ readonly runningNow: number }>();
let peakAgents = 0;

export function fakeEnginePeakAgents(): number {
  return peakAgents;
}

export function resetFakeEnginePeak(): void {
  peakAgents = 0;
}

function notePeak(): void {
  let now = 0;
  for (const h of live) now += h.runningNow;
  if (now > peakAgents) {
    peakAgents = now;
    log.info('fake engine agents at once', { running: now, peak: peakAgents });
  }
}

export interface FakeEngineOptions {
  /**
   * One stand-in LLM call per task attempt, through the gateway (`createEngine`). An
   * `AiUnavailableError` fails the task (the provider's message as the agent's last output line,
   * no `task_failure`, then `not_done`); any other failure ends the engine run with an `OursError`.
   */
  llm?: () => Promise<void>;
}

export class FakeEngine implements EngineAdapter {
  constructor(private readonly options: FakeEngineOptions = {}) {}

  async start(opts: StartOpts): Promise<EngineHandle> {
    const handle = new FakeEngineHandle(opts, this.options.llm);
    handle.begin();
    return handle;
  }
}

class FakeEngineHandle implements EngineHandle {
  readonly events = new AsyncQueue<EngineEvent>();
  private readonly tasks = new Map<string, EngineTask>();
  private readonly running = new Set<string>();
  /** Open escalations: escalation id → engine task id. */
  private readonly escalations = new Map<string, string>();
  /** Open review step escalations (`@tester`, `@review`): escalation id → what ends the wait. */
  private readonly reviewEscalations = new Map<
    string,
    { node: string; settle: (r: Resolution) => void }
  >();
  /** Every resolution this handle got, in order (for specs). */
  readonly resolutions: {
    escalationId: string;
    engineTaskId: string;
    resolution: Resolution;
  }[] = [];
  /** Waived test cases (by case id) → the guidance, which becomes their note. */
  private readonly waived = new Map<string, string>();
  /** Repos (by dir) whose review a `stop` ended → the escalation's cases. */
  private readonly reviewStopped = new Map<string, string[]>();
  private readonly repoLocks = new Map<string, Promise<unknown>>();
  private readonly wakers = new Set<() => void>();
  private readonly concurrency: number;
  /** Each repo's own agents at once (by repo dir), when the scheduler gave them. */
  private readonly concurrencyByRepo: Map<string, number> | null;
  /** Each repo's reviewers file (by repo dir), when it has one. */
  private readonly reviewers: Map<string, unknown>;
  private readonly workdir: string;
  private readonly scenario: FakeScenario | null;
  private readonly testCases: EngineTestCase[];
  private readonly escalate: FakeEscalation[];
  private stopping: 'soft' | 'hard' | null = null;
  private idleSent = false;
  private finished = false;
  private pumping = false;
  private pumpAgain = false;
  /** Each repo's own pipeline (the real engine runs one review loop per repo), by runRepoId. */
  private readonly pipelines = new Map<string, Map<string, PipelineNode>>();
  private readonly pipelineStates = new Map<
    string,
    'pending' | 'running' | 'done'
  >();
  /** The last graph sent per repo (its JSON), to send only changes. */
  private readonly sentGraphs = new Map<string, string>();

  constructor(
    opts: StartOpts,
    private readonly llm?: () => Promise<void>,
  ) {
    this.concurrencyByRepo = opts.concurrencyByRepo ?? null;
    this.reviewers = opts.reviewers ?? new Map();
    this.concurrency = this.concurrencyByRepo
      ? [...this.concurrencyByRepo.values()].reduce((a, b) => a + Math.max(1, b), 0)
      : Math.max(1, opts.concurrency);
    this.workdir = opts.workdir;
    this.scenario = opts.scenario;
    this.testCases = opts.testCases ?? [];
    this.escalate = scenarioEscalations(opts.scenario);
    const stored = this.load();
    const saved = opts.resume ? stored : {};
    const done = new Set(opts.doneTasks ?? []);
    opts.tasks.forEach((spec, i) => {
      const prev = saved[spec.engineTaskId];
      const merged = done.has(spec.engineTaskId) || prev?.state === 'merged';
      this.tasks.set(spec.engineTaskId, {
        ...spec,
        dependsOn: [...spec.dependsOn],
        num: spec.num ?? i + 1,
        state: merged ? 'merged' : 'not_started',
        run: 0,
        // Kept on a new engine run too (a retry with a note), so `failTaskAttempts` counts every attempt.
        failedAttempts: stored[spec.engineTaskId]?.failedAttempts ?? 0,
        // A task whose spec holds the user's decision (a continuation's answer) doesn't escalate again.
        // One still waiting on its escalation raises it again, as the real engine does on a resume.
        escalatedOnce:
          (prev?.state === 'escalated'
            ? false
            : (prev?.escalatedOnce ?? false)) ||
          spec.spec.includes(DECISION_HEADING),
      });
    });
  }

  begin(): void {
    live.add(this);
    this.writeTaskFolders();
    this.persist();
    this.emitGraphs();
    this.pump();
  }

  snapshotDir(): string {
    return this.workdir;
  }

  /** How many of its tasks run now (for the peak across engine runs). */
  get runningNow(): number {
    return this.running.size;
  }

  /* ---------------- Control ---------------- */

  async resolve(escalationId: string, r: Resolution): Promise<void> {
    const review = this.reviewEscalations.get(escalationId);
    if (review) {
      this.reviewEscalations.delete(escalationId);
      this.resolutions.push({
        escalationId,
        engineTaskId: review.node,
        resolution: r,
      });
      review.settle(r);
      return;
    }
    const taskId = this.escalations.get(escalationId);
    if (!taskId) throw new Error(`Unknown escalation ${escalationId}`);
    this.escalations.delete(escalationId);
    this.resolutions.push({ escalationId, engineTaskId: taskId, resolution: r });
    const task = this.tasks.get(taskId)!;
    if (r.kind === 'continue') {
      this.transcript(task, 'agent', `Guidance: ${r.guidance}`);
    } else if (r.kind === 'drop') {
      this.drop(r.engineTaskIds);
    } else if (r.kind === 'stop') {
      // The engine's `abort` of a task escalation: the task isn't done.
      this.setState(task, 'not_done');
    } else {
      this.applyChanges(task, r.planChanges);
    }
    if (task.state === 'escalated' && !this.finished) this.resume(task);
    this.pump();
  }

  async hardStop(): Promise<void> {
    if (this.stopping === 'hard') return;
    this.stopping = 'hard';
    for (const id of [...this.running]) {
      const task = this.tasks.get(id)!;
      task.run++;
      this.running.delete(id);
      this.setState(task, 'not_done');
    }
    for (const wake of [...this.wakers]) wake();
    this.pump();
  }

  /* ---------------- Scheduling ---------------- */

  /** Starts the ready tasks, then reports idle or finished when nothing can move. Not re-entrant. */
  private pump(): void {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        this.pumpOnce();
      } while (this.pumpAgain && !this.finished);
    } finally {
      this.pumping = false;
    }
  }

  private pumpOnce(): void {
    if (this.finished) return;
    if (!this.stopping) {
      for (const task of this.tasks.values()) {
        if (this.running.size >= this.concurrency) break;
        if (task.state === 'not_started' && this.depsMerged(task) && this.repoHasRoom(task.repoDir))
          this.start(task);
      }
      this.startPipelines();
    }
    if (this.running.size > 0) return;
    if (this.stopping) return this.finish();
    if (
      this.reviewEscalations.size > 0 ||
      [...this.tasks.values()].some((t) => this.waitsOnEscalation(t))
    ) {
      if (!this.idleSent) {
        this.idleSent = true;
        this.emit({ type: 'idle' });
      }
      return;
    }
    // Every repo's tasks are done: the run finishes once the pipelines still running end.
    if ([...this.pipelineStates.values()].includes('running')) return;
    this.finish();
  }

  /** The repo's reviewers file, from the first task of the run repo. */
  private reviewersFileOf(runRepoId: string): unknown | null {
    const task = [...this.tasks.values()].find((t) => t.runRepoId === runRepoId);
    return (task && this.reviewers.get(task.repoDir)) ?? null;
  }

  /** `@<id>` of each custom reviewer of the repo's reviewers file, enabled or not. */
  private customReviewers(runRepoId: string): { id: string; name: string; enabled: boolean }[] {
    const file = this.reviewersFileOf(runRepoId);
    if (file === null) return [];
    const raw = (file as { reviewers?: unknown }).reviewers;
    const enabled = new Map<string, boolean>(
      Array.isArray(raw)
        ? raw.flatMap((r: { id?: unknown; enabled?: unknown }) =>
            typeof r?.id === 'string' ? [[r.id, r.enabled !== false] as const] : [],
          )
        : [],
    );
    return reviewersOfFile(file)
      .filter((r) => r.id !== 'code' && r.id !== 'tester')
      .map((r) => ({ id: r.id, name: r.name, enabled: enabled.get(r.id) ?? true }));
  }

  /** The repo's pipeline: `FAKE_PIPELINE` with a node per custom reviewer, before the fixer. */
  private pipelineDef(runRepoId: string): typeof FAKE_PIPELINE {
    const custom = this.customReviewers(runRepoId);
    if (custom.length === 0) return FAKE_PIPELINE;
    const nodes = custom.map((c) => ({ id: `@${c.id}`, title: c.name, after: ['@gate'] as readonly string[] }));
    return FAKE_PIPELINE.flatMap((n) =>
      n.id === '@fixer'
        ? [...nodes, { ...n, after: [...n.after, ...nodes.map((c) => c.id)] }]
        : [n],
    );
  }

  /** One repo's pipeline nodes, all pending at first (a disabled reviewer's is skipped). */
  private pipelineOf(runRepoId: string): Map<string, PipelineNode> {
    let p = this.pipelines.get(runRepoId);
    if (!p) {
      const off = new Set(this.customReviewers(runRepoId).filter((c) => !c.enabled).map((c) => `@${c.id}`));
      p = new Map(
        this.pipelineDef(runRepoId).map((n) => [
          n.id,
          { status: off.has(n.id) ? 'skipped' : 'pending' } as PipelineNode,
        ]),
      );
      this.pipelines.set(runRepoId, p);
    }
    return p;
  }

  /** Starts the pipeline of each repo whose tasks are all done (when one of them merged). */
  private startPipelines(): void {
    for (const runRepoId of new Set(
      [...this.tasks.values()].map((t) => t.runRepoId),
    )) {
      if ((this.pipelineStates.get(runRepoId) ?? 'pending') !== 'pending')
        continue;
      const own = [...this.tasks.values()].filter(
        (t) => t.runRepoId === runRepoId,
      );
      if (
        !own.every((t) => isTerminal(t.state)) ||
        !own.some((t) => t.state === 'merged')
      )
        continue;
      this.pipelineStates.set(runRepoId, 'running');
      void this.runPipeline(runRepoId)
        .catch((err) =>
          log.error('fake engine pipeline failed', { error: String(err) }),
        )
        .finally(() => {
          this.pipelineStates.set(runRepoId, 'done');
          this.pump();
        });
    }
  }

  /** Steps through one repo's `FAKE_PIPELINE`: each ready node runs, then ends done. A stop cuts it short. */
  private async runPipeline(runRepoId: string): Promise<void> {
    const stepMs = ((this.scenario?.taskSeconds ?? 1) * 1000) / 3;
    const pipeline = this.pipelineOf(runRepoId);
    let raised = false;
    for (;;) {
      if (this.finished || this.stopping) return;
      const ready = this.pipelineDef(runRepoId).filter(
        (n) =>
          pipeline.get(n.id)!.status === 'pending' &&
          n.after.every((a) => ['done', 'skipped'].includes(pipeline.get(a)?.status ?? '')),
      );
      if (ready.length === 0) {
        this.emitReviewResults(runRepoId);
        return;
      }
      for (const n of ready)
        pipeline.set(n.id, { status: 'running', startedAt: Date.now() });
      this.emitGraphs();
      await this.sleep(stepMs);
      if (this.finished || this.stopping) return;
      for (const n of ready)
        pipeline.set(n.id, {
          ...pipeline.get(n.id)!,
          status: 'done',
          endedAt: Date.now(),
        });
      this.emitGraphs();
      if (
        !raised &&
        REVIEW_NODES.every((id) =>
          ['done', 'skipped'].includes(pipeline.get(id)?.status ?? ''),
        )
      ) {
        raised = true;
        if ((await this.raiseReviewEscalations(runRepoId)) === 'stop') return;
      }
    }
  }

  /**
   * The scenario's review step escalations (`reviewEscalate`), on the first repo's pipeline once its
   * reviewers ran: one at a time, each waiting for its resolution. `stop` ends the review.
   */
  private async raiseReviewEscalations(
    runRepoId: string,
  ): Promise<'go' | 'stop'> {
    const first = this.tasks.values().next().value;
    if (!first || first.runRepoId !== runRepoId) return 'go';
    let reviews = 0;
    for (const e of scenarioReviewEscalations(this.scenario)) {
      if (this.finished || this.stopping) return 'stop';
      const escalationId = uuidv7();
      const resolution = new Promise<Resolution | null>((settle) => {
        const wake = () => {
          this.wakers.delete(wake);
          settle(null);
        };
        this.wakers.add(wake);
        this.reviewEscalations.set(escalationId, {
          node: e.node,
          settle: (r) => {
            this.wakers.delete(wake);
            settle(r);
          },
        });
      });
      const isReview = e.node === '@review';
      this.emit({
        type: 'escalation',
        escalationId,
        engineTaskId: e.node,
        category: isReview ? 'code' : 'spec',
        source: isReview ? 'review' : 'tester',
        findings: [...e.findings],
        cases: [...e.cases],
        ...(isReview ? { reviewEscalation: ++reviews === 1 ? 1 : 2 } : {}),
        reason:
          e.reason ??
          (isReview
            ? 'The fix passes ran out with failing test cases.'
            : 'A test plan case contradicts the spec.'),
        evidence: [],
      });
      this.idleSent = false;
      this.pump();
      const r = await resolution;
      this.reviewEscalations.delete(escalationId);
      this.idleSent = false;
      // A hard stop while it was open.
      if (!r || this.finished || this.stopping) return 'stop';
      if (r.kind === 'stop') {
        this.reviewStopped.set(first.repoDir, [...e.cases]);
        return 'stop';
      }
      if (r.kind === 'continue' && r.waive?.length) {
        for (const f of r.waive) this.waived.set(findingCase(f), r.guidance);
      }
    }
    return 'go';
  }

  /** The reviewers' results at the end of the review step: all `reviewed`, with no findings. */
  private emitReviewResults(runRepoId: string): void {
    const off = new Set(this.customReviewers(runRepoId).filter((c) => !c.enabled).map((c) => c.id));
    this.emit({
      type: 'review_results',
      runRepoId,
      reviewers: reviewersOfFile(this.reviewersFileOf(runRepoId)).map((r) => ({
        ...r,
        status: off.has(r.id) ? ('not_needed' as const) : ('reviewed' as const),
        summary: null,
        findings: [],
      })),
    });
  }

  /** The graph of one repo's run: its tasks, then the pipeline after its leaf tasks. */
  private graphOf(runRepoId: string): EngineGraph {
    const tasks = [...this.tasks.values()].filter(
      (t) => t.runRepoId === runRepoId,
    );
    const ids = new Set(tasks.map((t) => t.engineTaskId));
    const dependedOn = new Set(tasks.flatMap((t) => t.dependsOn));
    const leaves = tasks
      .filter((t) => !dependedOn.has(t.engineTaskId))
      .map((t) => t.engineTaskId);
    const time = (n: { startedAt?: number; endedAt?: number }) => ({
      ...(n.startedAt !== undefined ? { startedAt: n.startedAt } : {}),
      ...(n.endedAt !== undefined ? { endedAt: n.endedAt } : {}),
    });
    return {
      nodes: [
        ...tasks.map((t) => ({
          id: t.engineTaskId,
          title: t.title,
          status: NODE_STATUS[t.state],
          ...time(t),
        })),
        ...this.pipelineDef(runRepoId).map((n) => {
          const p = this.pipelineOf(runRepoId).get(n.id)!;
          return { id: n.id, title: n.title, status: p.status, ...time(p) };
        }),
      ],
      edges: [
        ...tasks.flatMap((t) =>
          t.dependsOn
            .filter((d) => ids.has(d))
            .map((d) => ({ from: d, to: t.engineTaskId })),
        ),
        ...this.pipelineDef(runRepoId).flatMap((n) =>
          (n.after.length ? n.after : leaves).map((from) => ({
            from,
            to: n.id,
          })),
        ),
      ],
    };
  }

  /** Sends each repo's graph that changed since it was last sent. */
  private emitGraphs(): void {
    for (const runRepoId of new Set(
      [...this.tasks.values()].map((t) => t.runRepoId),
    )) {
      const graph = this.graphOf(runRepoId);
      const json = JSON.stringify(graph);
      if (this.sentGraphs.get(runRepoId) === json) continue;
      this.sentGraphs.set(runRepoId, json);
      this.emit({ type: 'engine_graph', runRepoId, graph });
    }
  }

  /** Whether the repo runs fewer tasks than its own agents at once (always, without per-repo shares). */
  private repoHasRoom(repoDir: string): boolean {
    const limit = this.concurrencyByRepo?.get(repoDir);
    if (limit === undefined) return true;
    let n = 0;
    for (const id of this.running) if (this.tasks.get(id)?.repoDir === repoDir) n++;
    return n < Math.max(1, limit);
  }

  /**
   * Writes the task folder the engine run got, as the real engine does: per repo, a file per task
   * and `test-plan.json` with that repo's cases (and the joint ones), each with its slice.
   */
  private writeTaskFolders(): void {
    const dirs = [...new Set([...this.tasks.values()].map((t) => t.repoDir))];
    for (const dir of dirs) {
      const folder = join(this.workdir, TASKS_DIR, basename(dir));
      rmSync(folder, { recursive: true, force: true });
      mkdirSync(folder, { recursive: true });
      for (const t of this.tasks.values()) {
        if (t.repoDir !== dir) continue;
        writeFileSync(
          join(folder, `${t.engineTaskId}.json`),
          `${JSON.stringify({ id: t.engineTaskId, content: `# ${t.title}\n\n${t.spec.trim()}\n`, dependencies: t.dependsOn }, null, 2)}\n`,
        );
      }
      const cases = this.testCases.filter((c) => c.repoDir === dir || c.repoDir === null);
      if (cases.length > 0)
        writeFileSync(
          join(folder, 'test-plan.json'),
          `${JSON.stringify({ cases: cases.map(({ repoDir: _dir, ...c }) => ({ ...c, priority: 'must' })) }, null, 2)}\n`,
        );
    }
  }

  private depsMerged(task: EngineTask): boolean {
    return task.dependsOn.every((d) => {
      const dep = this.tasks.get(d);
      return !dep || dep.state === 'merged';
    });
  }

  /** The task is escalated, or is pending and (transitively) depends on one that is. */
  private waitsOnEscalation(
    task: EngineTask,
    seen = new Set<string>(),
  ): boolean {
    if (task.state === 'escalated') return true;
    if (task.state !== 'not_started' || seen.has(task.engineTaskId))
      return false;
    seen.add(task.engineTaskId);
    return task.dependsOn.some((d) => {
      const dep = this.tasks.get(d);
      return dep ? this.waitsOnEscalation(dep, seen) : false;
    });
  }

  /** A task's LLM call failed: the engine run ends with an `OursError` (the sandbox's error). */
  private abort(err: unknown): void {
    if (this.finished) return;
    this.finished = true;
    live.delete(this);
    this.events.fail(
      err instanceof ReportedError
        ? err
        : new OursError(
            `A task agent's model call failed: ${err instanceof Error ? err.message : String(err)}`,
            'task_agent',
          ),
    );
  }

  private finish(): void {
    if (this.finished) return;
    // Tasks that never got to run (a stop, or a dependency that isn't done) are not done.
    for (const task of this.tasks.values())
      if (!isTerminal(task.state)) this.setState(task, 'not_done');
    this.finished = true;
    live.delete(this);
    const notDone = [...this.tasks.values()]
      .filter((t) => t.state !== 'merged' && t.state !== 'dropped')
      .map((t) => t.engineTaskId);
    this.emit({ type: 'finished', notDone, ...this.testPlanResults() });
    this.events.end();
  }

  /**
   * The fake live tester's verdicts (`scenario.testVerdicts`, else `pass`), like the real engine's:
   * a repo whose tasks didn't all merge was never tested; with several repos the joint cases are
   * tested once every repo is done, and a failing joint `must` case leaves every repo not done; a
   * failing `must` case leaves its repo not done.
   */
  private testPlanResults(): {
    testPlan?: EngineCaseResult[];
    notDoneRepos?: { repoDir: string; reason: string }[];
  } {
    if (this.testCases.length === 0) return {};
    const dirs = [...new Set([...this.tasks.values()].map((t) => t.repoDir))];
    const tested = (dir: string) =>
      !this.stopping &&
      [...this.tasks.values()].every(
        (t) =>
          t.repoDir !== dir || t.state === 'merged' || t.state === 'dropped',
      );
    const results: EngineCaseResult[] = this.testCases.map((c) => {
      const base = {
        id: c.id,
        title: c.title,
        repoDir: c.repoDir,
      };
      const dir = c.repoDir ?? (dirs.length === 1 ? dirs[0]! : null);
      if (dir === null && !dirs.every(tested)) {
        return {
          ...base,
          verdict: 'blocked',
          note: 'Not run: a repo isn’t done, so the repos weren’t tested together',
        };
      }
      if (dir !== null && !tested(dir))
        return {
          ...base,
          verdict: 'blocked',
          note: 'The engine run ended before the live tester ran',
        };
      const waivedNote = this.waived.get(c.id);
      if (waivedNote !== undefined)
        return { ...base, verdict: 'waived', note: waivedNote };
      const verdict = this.scenario?.testVerdicts?.[c.id] ?? 'pass';
      return {
        ...base,
        verdict,
        ...(verdict === 'pass'
          ? {}
          : { note: `The fake tester says ${verdict}` }),
      };
    });
    const jointFailed =
      dirs.length > 1
        ? firstFailure(results.filter((r) => r.repoDir === null))
        : undefined;
    const notDoneRepos = dirs.flatMap((dir) => {
      const failed =
        firstFailure(
          results.filter(
            (r) => (r.repoDir ?? (dirs.length === 1 ? dirs[0] : null)) === dir,
          ),
        ) ?? jointFailed;
      if (failed) return [{ repoDir: dir, reason: failureReason(failed) }];
      // A `stop` ended its review: name the escalation's first case.
      const stopped = this.reviewStopped.get(dir);
      if (!stopped) return [];
      const id = stopped[0];
      const c = results.find((r) => r.id === id);
      return [
        {
          repoDir: dir,
          reason: c
            ? failureReason({ id: c.id, title: c.title })
            : `The review was stopped${id ? ` on test case ${id}` : ''}`,
        },
      ];
    });
    return {
      testPlan: results,
      ...(notDoneRepos.length ? { notDoneRepos } : {}),
    };
  }

  private start(task: EngineTask): void {
    this.running.add(task.engineTaskId);
    notePeak();
    const run = ++task.run;
    this.setState(task, 'running');
    const esc = this.escalate.find((e) => e.task === task.num);
    if (esc && !task.escalatedOnce) {
      task.escalatedOnce = true;
      this.running.delete(task.engineTaskId);
      this.setState(task, 'escalated');
      const escalationId = uuidv7();
      this.escalations.set(escalationId, task.engineTaskId);
      this.emit({
        type: 'escalation',
        escalationId,
        engineTaskId: task.engineTaskId,
        category: esc.category,
        source: 'agent',
        findings: [],
        cases: [],
        reason: esc.reason ?? 'The spec and the code disagree.',
        evidence: [{ type: 'spec', quote: task.spec.split('\n')[0] ?? '' }],
      });
      return;
    }
    this.launch(task, run);
  }

  /** An escalated task goes back to running and finishes normally. */
  private resume(task: EngineTask): void {
    this.running.add(task.engineTaskId);
    notePeak();
    const run = ++task.run;
    this.setState(task, 'running');
    this.launch(task, run);
  }

  private launch(task: EngineTask, run: number): void {
    void this.work(task, run).catch((err) => {
      log.error('fake engine task failed', {
        engineTaskId: task.engineTaskId,
        error: String(err),
      });
      if (task.run !== run || this.finished) return;
      this.running.delete(task.engineTaskId);
      this.setState(task, 'not_done');
      this.pump();
    });
  }

  private async work(task: EngineTask, run: number): Promise<void> {
    const alive = () => task.run === run && !this.finished;
    const id = task.engineTaskId;
    const path = `gx-fake/${id}.md`;
    const steps: {
      activity: string;
      kind: 'agent' | 'tool' | 'shell';
      text: string;
      source: string;
    }[] = [
      {
        activity: 'Reading the code',
        kind: 'agent',
        text: `Reading the code for “${task.title}”.`,
        source: 'Coder',
      },
      {
        activity: `Editing ${path}`,
        kind: 'tool',
        text: `Edit ${path}`,
        source: 'Coder',
      },
      {
        activity: 'running `npm test`',
        kind: 'shell',
        text: '$ npm test',
        source: 'Checks round 1',
      },
    ];
    if (this.scenario?.fixRound) {
      steps.push(
        {
          activity: 'Fixing the failing check',
          kind: 'agent',
          text: 'The check failed; fixing it.',
          source: 'Fix round 1',
        },
        {
          activity: 'running `npm test`',
          kind: 'shell',
          text: '$ npm test',
          source: 'Checks round 2',
        },
      );
    }
    // The task's agent talks to its model first (through the gateway).
    if (this.llm) {
      try {
        await this.llm();
      } catch (err) {
        if (!alive()) return;
        // The AI provider is unavailable: the task fails as a real one does. The agent's output
        // ends with the provider's message, and no `task_failure` comes: graph-execution's failure
        // summary is an AI call too, and fails the same way. The runner checks the provider, waits
        // and restarts the task at the same attempt.
        if (err instanceof AiUnavailableError) {
          this.running.delete(id);
          this.transcript(task, 'agent', err.message, 'Coder');
          this.setState(task, 'not_done');
          this.pump();
          return;
        }
        this.abort(err);
        return;
      }
      if (!alive()) return;
    }
    const stepMs = ((this.scenario?.taskSeconds ?? 1) * 1000) / steps.length;
    for (const [i, step] of steps.entries()) {
      this.emit({
        type: 'task_activity',
        engineTaskId: id,
        activity: step.activity,
      });
      this.transcript(task, step.kind, step.text, step.source);
      // The checks fail on the tests that already failed before the run, and the task still passes.
      if (step.kind === 'shell') {
        for (const name of this.scenario?.baselineFailingTests ?? [])
          this.transcript(
            task,
            'shell',
            `FAIL ${name} (already failing before the run, ignored)`,
            step.source,
          );
      }
      if (i === 0 && this.failsNow(task)) {
        task.failedAttempts++;
        this.running.delete(id);
        this.emit({
          type: 'task_failure',
          engineTaskId: id,
          cause: 'Fake failure',
          verdict: 'likely_to_work',
        });
        this.setState(task, 'not_done');
        this.pump();
        return;
      }
      await this.sleep(stepMs);
      if (!alive()) return;
    }

    // `slowTask`: this task takes `ms` of wall time more before it merges.
    if (this.scenario?.slowTask?.seq === task.num) {
      await this.sleep(this.scenario.slowTask.ms);
      if (!alive()) return;
    }
    const content = `# ${task.title}\n\n${task.spec}\n`;
    const diff = await this.withRepoLock(task.repoDir, async () => {
      // Stopped while waiting for the lock: the task is not done, so it leaves nothing behind.
      if (!alive()) return null;
      await mkdir(join(task.repoDir, 'gx-fake'), { recursive: true });
      await writeFile(join(task.repoDir, path), content);
      await git(['add', '--', path], { cwd: task.repoDir });
      // `addFiles`: task 1 also commits these, as a careless agent would (for the PR filter).
      if (task.num === 1 && this.scenario?.addFiles) {
        for (const [extra, text] of Object.entries(this.scenario.addFiles)) {
          await mkdir(dirname(join(task.repoDir, extra)), { recursive: true });
          await writeFile(join(task.repoDir, extra), text);
          await git(['add', '-f', '--', extra], { cwd: task.repoDir });
        }
      }
      await git(['commit', '--quiet', '-m', task.title], { cwd: task.repoDir });
      // Stopped while committing: undo the commit (still the last one, under the lock).
      if (!alive()) {
        await git(['reset', '--quiet', '--hard', 'HEAD~1'], {
          cwd: task.repoDir,
        });
        return null;
      }
      // `parentChanged`: the parent's branch moves on now, conflicting with this task's file.
      const changed = this.scenario?.parentChanged;
      if (changed?.task === task.num) {
        await changeParentBranch(task.repoDir, changed.parent, path);
        log.info('fake: the parent slice changed after its child started', {
          parent: changed.parent,
        });
      }
      return parseNumstat(
        await git(['show', '--numstat', '--format=', 'HEAD'], {
          cwd: task.repoDir,
        }),
      );
    });
    if (!diff || !alive()) return;
    this.emit({
      type: 'task_diff',
      engineTaskId: id,
      linesAdded: diff.reduce((n, f) => n + f.added, 0),
      linesDeleted: diff.reduce((n, f) => n + f.deleted, 0),
      files: diff,
    });
    this.setState(task, 'validating');
    // Failing checks: a fix round (back to running), then the checks again.
    for (let n = this.scenario?.failChecks ?? 0; n > 0; n--) {
      await this.sleep(1);
      if (!alive()) return;
      this.setState(task, 'running');
      await this.sleep(1);
      if (!alive()) return;
      this.setState(task, 'validating');
    }
    this.setState(task, 'merging');
    this.running.delete(id);
    this.setState(
      task,
      'merged',
      `Added gx-fake/${id}.md for "${task.title}".`,
    );
    this.pump();
  }

  /* ---------------- Resolutions ---------------- */

  /** Drops each listed task and every task that depends on it (transitively), unless merged. */
  private drop(ids: string[]): void {
    const doomed = new Set(ids.filter((id) => this.tasks.has(id)));
    let grew = true;
    while (grew) {
      grew = false;
      for (const t of this.tasks.values()) {
        if (
          !doomed.has(t.engineTaskId) &&
          t.dependsOn.some((d) => doomed.has(d))
        ) {
          doomed.add(t.engineTaskId);
          grew = true;
        }
      }
    }
    for (const id of doomed) {
      const task = this.tasks.get(id)!;
      if (isTerminal(task.state)) continue;
      if (this.running.delete(id)) task.run++;
      for (const [escId, taskId] of this.escalations)
        if (taskId === id) this.escalations.delete(escId);
      this.setState(task, 'dropped');
    }
  }

  private applyChanges(
    escalated: EngineTask,
    changes: Extract<Resolution, { kind: 'change' }>['planChanges'],
  ): void {
    for (const { op, task: change } of changes) {
      const existing = this.tasks.get(change.engineTaskId);
      if (op === 'add') {
        if (existing) continue;
        this.tasks.set(change.engineTaskId, {
          engineTaskId: change.engineTaskId,
          runRepoId: change.runRepoId ?? escalated.runRepoId,
          repoDir: change.repoDir ?? escalated.repoDir,
          title: change.title ?? `Task ${change.engineTaskId}`,
          spec: change.spec ?? '',
          dependsOn: [...(change.dependsOn ?? [])],
          num: Math.max(0, ...[...this.tasks.values()].map((t) => t.num)) + 1,
          state: 'not_started',
          run: 0,
          escalatedOnce: false,
          failedAttempts: 0,
        });
      } else if (op === 'edit') {
        if (
          !existing ||
          (existing.state !== 'not_started' && existing.state !== 'escalated')
        )
          continue;
        if (change.title !== undefined) existing.title = change.title;
        if (change.spec !== undefined) existing.spec = change.spec;
        if (change.dependsOn !== undefined)
          existing.dependsOn = [...change.dependsOn];
      } else {
        if (!existing || existing.state !== 'not_started') continue;
        this.setState(existing, 'dropped');
        for (const t of this.tasks.values())
          t.dependsOn = t.dependsOn.filter((d) => d !== change.engineTaskId);
      }
    }
    this.persist();
  }

  /* ---------------- Helpers ---------------- */

  private emit(event: EngineEvent): void {
    this.events.push(event);
  }

  private transcript(
    task: EngineTask,
    kind: 'agent' | 'tool' | 'shell',
    text: string,
    source?: string,
  ): void {
    this.emit({
      type: 'transcript_line',
      engineTaskId: task.engineTaskId,
      line: { kind, text, ...(source ? { source } : {}) },
    });
  }

  private readonly steps = new StepTracker();

  private setState(task: EngineTask, state: TaskState, summary?: string): void {
    task.state = state;
    if (state === 'running') {
      task.startedAt = Date.now();
      delete task.endedAt;
    } else if (isTerminal(state) && task.startedAt !== undefined) {
      task.endedAt = Date.now();
    }
    this.idleSent = false;
    this.emit({
      type: 'task_state',
      engineTaskId: task.engineTaskId,
      state,
      ...(summary ? { summary } : {}),
    });
    const step = this.steps.enter(task.engineTaskId, state);
    if (step)
      this.emit({
        type: 'task_activity',
        engineTaskId: task.engineTaskId,
        activity: step,
        step,
      });
    this.emitGraphs();
    this.persist();
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wakers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakers.add(done);
    });
  }

  /** Runs `fn` after every earlier holder of the repo's lock (commits in one repo are serialised). */
  private withRepoLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.repoLocks.get(dir) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.repoLocks.set(dir, next);
    return next;
  }

  /** `failTask` fails this attempt: every attempt, or only the first `failTaskAttempts`. */
  private failsNow(task: EngineTask): boolean {
    if (this.scenario?.failTask !== task.num) return false;
    const limit = this.scenario.failTaskAttempts;
    return limit === undefined || task.failedAttempts < limit;
  }

  private statePath(): string {
    return join(this.workdir, STATE_FILE);
  }

  private load(): Record<
    string,
    { state: TaskState; escalatedOnce?: boolean; failedAttempts?: number }
  > {
    const path = this.statePath();
    if (!existsSync(path)) return {};
    try {
      return (
        (
          JSON.parse(readFileSync(path, 'utf8')) as {
            tasks?: Record<string, { state: TaskState }>;
          }
        ).tasks ?? {}
      );
    } catch (err) {
      log.warn('the fake engine’s state file can’t be read, starting over', {
        error: String(err),
      });
      return {};
    }
  }

  private persist(): void {
    const tasks = Object.fromEntries(
      [...this.tasks.values()].map((t) => [
        t.engineTaskId,
        {
          state: t.state,
          escalatedOnce: t.escalatedOnce,
          ...(t.failedAttempts ? { failedAttempts: t.failedAttempts } : {}),
        },
      ]),
    );
    mkdirSync(join(this.workdir, '.gx-fake-engine'), { recursive: true });
    writeFileSync(this.statePath(), JSON.stringify({ tasks }, null, 2));
  }
}

/** `git show --numstat` lines (`added\tdeleted\tpath`; binary files show `-`). */
export function parseNumstat(
  out: string,
): { path: string; added: number; deleted: number }[] {
  return out
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      const [a, d, ...rest] = l.split('\t');
      return {
        path: rest.join('\t'),
        added: Number.parseInt(a!, 10) || 0,
        deleted: Number.parseInt(d!, 10) || 0,
      };
    });
}
