import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { AiGaveUpError } from '../ai-unavailable.js';
import { StepTracker } from './steps.js';
import {
  appendFile,
  lstat,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Provider, TaskState } from '@graph-execution-cloud/contracts';
import { uuidv7 } from 'uuidv7';
import { git } from '../git.js';
import { log } from '../log.js';
import { parseNumstat } from './fake-engine.js';
import {
  loadGraphExecution,
  type GeEvent,
  type GeResolution,
  type GeRun,
  type GeTaskStatus,
} from './graph-execution-api.js';
import { LogFollower } from './log-follower.js';
import type { EngineOutputEvent } from './engine-output.js';
import { AsyncQueue } from './queue.js';
import { splitAgents } from './share.js';
import { OursError } from '../errors.js';
import {
  firstFailure,
  failureReason,
  readFinalVerdicts,
} from './test-verdicts.js';
import { readReviewResults } from './review-results.js';
import { allBlocked } from '../agents/real-joint-tester.js';
import { ActivityRelay } from './activity-relay.js';
import type {
  EngineAdapter,
  EngineCaseResult,
  EngineEvent,
  EngineHandle,
  EngineTaskSpec,
  EngineTestCase,
  JointFixer,
  JointTester,
  MetricEvent,
  Resolution,
} from './types.js';
import {
  TEST_PLAN_FILE,
  testPlanFileProblems,
  validateTasksDir,
  type TaskFile,
  type TestPlanFile,
} from './validate-tasks.js';

/**
 * The real engine (ENGINE=real): drives the `graph-execution` package through
 * `graph-execution-api.ts`.
 *
 * - One repo: the tasks go to `<repo>/.agents/tasks/<seq>.json` and the PRD to `.agents/prd.md`.
 * - Several repos: a project folder `<workdir>/project/` (`project.json`, `repos/<name>` linking
 *   each checkout, `contract.md`, `specs/<name>.md`, `tasks/<name>/`). The engine turns
 *   escalation off in its project mode, so each repo with tasks runs as its own engine run on
 *   `tasks/<name>/` with `specs/<name>.md` plus the contract. That's equivalent because a plan
 *   never has dependencies across repos (they're refused here).
 *
 * Runs use `--no-merge`; when one ends, its repo's branch is fast-forwarded to the engine's
 * integration branch, so the rest of the runner finds the work on the repo's branch (as with
 * the fake engine).
 *
 * Test plan (PRD 7.4): the planner's cases go to graph-execution's `test-plan.json`
 * (`writeTestPlan`): one repo → `<repo>/.agents/tasks/test-plan.json` with every case; several →
 * `project/tasks/<name>/test-plan.json` with that repo's cases and `project/test-plan.json` with
 * the `joint` ones. A folder with no cases gets no file.
 *
 * Test plan results (task 15's findings, checked against graph-execution 2.0.8 `dist/runner/run.js`
 * and `dist/review/phase.js`):
 *
 * - The tester reports a verdict for every case each review round, in
 *   `<repo>/.graph-execution/<run-id>/reports/round<N>/tester.json` (`cases[]`). When its run ends,
 *   the last round's verdicts are the final ones (`readFinalVerdicts` in `test-verdicts.ts`); a
 *   case without one counts as `blocked`. `finished.testPlan` carries them.
 * - A `must` case still failing after the last fix pass ends the engine's review `exhausted`: the
 *   CLI exits 1 (`EXIT_REVIEW_FAILED`), `state.json` gets `status: "failed"`, every task stays
 *   `merged` and the integration branch is set. graph-execution wouldn't apply such a result, so
 *   this adapter reports the repo in `finished.notDoneRepos` with the case named
 *   (`Test case TP-2 failed: …`); wrap-up then ends the run `partial`, so its PRs are
 *   drafts and no demo is recorded. The repo's branch still gets the work (`bringIn`), for the
 *   draft PR.
 * - In a multi-repo run the per-repo engine runs get no `--project` (escalation is off in the
 *   engine's project mode, see `graph-execution-api.ts`), so the engine runs no joint phase. This
 *   adapter runs it instead (`runJointTests`): once every repo's run ended with all its tasks done
 *   and its work is on the repo's branch, each repo is checked out (a detached worktree) at
 *   `<workdir>/joint/repos/<name>/` and the `JointTester` runs `project/test-plan.json`'s cases
 *   from `<workdir>/joint/`, as graph-execution's joint phase does. A failing joint `must` case
 *   leaves every repo not done (the joint phase is all or nothing). There is no fixer pass: the
 *   PRs become drafts with the case named. When a repo isn't done or the run was stopped, the
 *   joint cases are `blocked` with the reason.
 */

type StartOpts = Parameters<EngineAdapter['start']>[0];

const notChecked = (c: EngineTestCase, note: string): EngineCaseResult => ({
  id: c.id,
  title: c.title,
  repoDir: c.repoDir,
  verdict: 'blocked',
  note,
});

export const STATE_FILE = '.gx-real-engine.json';

const STATE_MAP: Record<Exclude<GeTaskStatus, 'removed'>, TaskState> = {
  pending: 'not_started',
  running: 'running',
  validating: 'validating',
  merging: 'merging',
  merged: 'merged',
  failed: 'not_done',
  escalated: 'escalated',
};

const ACTIVITY: Partial<Record<TaskState, string>> = {
  running: 'An agent is working on the task',
  validating: 'Running the checks',
  merging: 'Merging the task’s changes',
};

const TERMINAL: TaskState[] = ['merged', 'dropped', 'not_done'];

/** A task's way to `merged`. The engine is polled, so a quick task can skip steps between two polls. */
const MERGE_PATH: TaskState[] = ['running', 'validating', 'merging', 'merged'];

/**
 * The states to report for a task going from `from` to `to`: the steps the poll skipped on the
 * way to `merged`, then `to`. The server accepts only one step at a time.
 */
export function statesBetween(from: TaskState, to: TaskState): TaskState[] {
  const i = MERGE_PATH.indexOf(from);
  const j = MERGE_PATH.indexOf(to);
  if (j > i + 1) return MERGE_PATH.slice(Math.max(i + 1, 0), j + 1);
  return [to];
}

/** The task file's `content`: the task as Markdown. */
export function taskContent(t: Pick<EngineTaskSpec, 'title' | 'spec'>): string {
  return `# ${t.title}\n\n${t.spec.trim()}\n`;
}

/** Refuses a plan where a task depends on a task of another repo (the engine can't run those). */
export function checkNoCrossRepoDeps(
  tasks: Pick<EngineTaskSpec, 'engineTaskId' | 'runRepoId' | 'dependsOn'>[],
): void {
  const repoOf = new Map(tasks.map((t) => [t.engineTaskId, t.runRepoId]));
  const bad: string[] = [];
  for (const t of tasks) {
    for (const d of t.dependsOn) {
      const other = repoOf.get(d);
      if (other !== undefined && other !== t.runRepoId)
        bad.push(`task ${t.engineTaskId} depends on task ${d}`);
    }
  }
  if (bad.length > 0) {
    throw new Error(
      `The plan has dependencies across repos (${bad.join('; ')}). The engine runs each repo's tasks on their own, so a task may only depend on tasks of its own repo.`,
    );
  }
}

/** Repo folder names for the project folder: `A-Z a-z 0-9 _ -`, unique. */
function repoNames(dirs: string[]): Map<string, string> {
  const used = new Set<string>();
  const out = new Map<string, string>();
  for (const dir of dirs) {
    const base =
      basename(dir)
        .replace(/[^A-Za-z0-9_-]/g, '-')
        .replace(/^-+|-+$/g, '') || 'repo';
    let name = base;
    for (let i = 2; used.has(name); i++) name = `${base}-${i}`;
    used.add(name);
    out.set(dir, name);
  }
  return out;
}

/** Writes the task folder: a `<id>.json` per task, and `test-plan.json` when there are cases. */
async function writeTasks(
  dir: string,
  tasks: EngineTaskSpec[],
  cases: EngineTestCase[],
): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  for (const t of tasks) {
    const file: TaskFile = {
      id: t.engineTaskId,
      content: taskContent(t),
      dependencies: [...t.dependsOn],
    };
    await writeFile(
      join(dir, `${t.engineTaskId}.json`),
      `${JSON.stringify(file, null, 2)}\n`,
    );
  }
  await writeTestPlan(dir, cases);
  const result = validateTasksDir(dir);
  if (!result.ok)
    throw new Error(
      `The task folder ${dir} isn't valid:\n${result.problems.join('\n')}`,
    );
}

/**
 * The file's JSON for some cases: the graph-execution README's
 * `{ cases: [{ id, title, steps, expected, priority }] }`. Every case is `must`: the planner
 * doesn't rank cases, and graph-execution requires a priority.
 */
export function testPlanFile(cases: EngineTestCase[]): TestPlanFile {
  return {
    cases: cases.map((c) => ({
      id: c.id,
      title: c.title,
      steps: [...c.steps],
      expected: c.expected,
      priority: 'must',
      // graph-execution ignores fields it doesn't know; the slice tells a reader whose case it is.
      ...(c.slice !== undefined ? { slice: c.slice } : {}),
    })),
  };
}

/**
 * Writes `<dir>/test-plan.json` with `cases`, or removes it when there are none (graph-execution
 * refuses an empty plan). Throws when the file breaks graph-execution's rules.
 */
async function writeTestPlan(
  dir: string,
  cases: EngineTestCase[],
): Promise<void> {
  const path = join(dir, TEST_PLAN_FILE);
  if (cases.length === 0) {
    await rm(path, { force: true });
    return;
  }
  await mkdir(dir, { recursive: true });
  await writeFile(path, `${JSON.stringify(testPlanFile(cases), null, 2)}\n`);
  const problems = testPlanFileProblems(dir);
  if (problems.length > 0)
    throw new Error(
      `The test plan ${path} isn't valid:\n${problems.join('\n')}`,
    );
}

/** Keeps our files out of the repo's status (`.git/info/exclude` is local, never committed). */
async function excludeFromGit(repoDir: string, pattern: string): Promise<void> {
  if (!existsSync(join(repoDir, '.git'))) return;
  // A slice's worktree has a `.git` file: its excludes are the main repo's (`--git-common-dir`).
  const common = (
    await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: repoDir,
    }).catch(() => join(repoDir, '.git'))
  ).trim();
  const file = join(common, 'info', 'exclude');
  const current = existsSync(file) ? await readFile(file, 'utf8') : '';
  if (current.split('\n').includes(pattern)) return;
  await mkdir(join(common, 'info'), { recursive: true });
  await appendFile(
    file,
    `${current && !current.endsWith('\n') ? '\n' : ''}${pattern}\n`,
  );
}

/**
 * What `begin` does with a repo: resume its earlier engine run, or start a new one with `tasks`.
 * `merged`: the merged tasks the engine won't report or run again.
 */
type RepoPlan =
  | { kind: 'resume'; runId: string; merged: string[] }
  | { kind: 'fresh'; tasks: EngineTaskSpec[]; merged: string[] };

/** The parts of the engine's saved run (`<repo>/.graph-execution/<id>/state.json`) read here. */
interface EngineRunState {
  status?: string;
  abortedBy?: string;
  integrationBranch?: string;
  tasksSource?: string;
  tasksDir?: string;
  tasks?: Record<string, { status?: string; mergeCommit?: string }>;
}

const engineRunDir = (repoDir: string, runId: string) =>
  join(repoDir, '.graph-execution', runId);

function readEngineState(
  repoDir: string,
  runId: string,
): EngineRunState | null {
  try {
    return JSON.parse(
      readFileSync(join(engineRunDir(repoDir, runId), 'state.json'), 'utf8'),
    ) as EngineRunState;
  } catch {
    return null;
  }
}

/** Whether `graph-execution --resume` takes the run: it refuses a finished one and one an abort resolution ended. */
function resumable(s: EngineRunState): boolean {
  return (
    s.status !== 'done' &&
    s.status !== 'applied' &&
    s.abortedBy !== 'resolution'
  );
}

/**
 * The engine's own task list, by id: its copy once a resolution changed the tasks, else the
 * task folder it started with. Null when it can't be read.
 */
function readEngineTasks(
  repoDir: string,
  runId: string,
  s: EngineRunState,
): Map<string, { content: string; dependencies: string[] }> | null {
  const dir =
    s.tasksSource === 'run'
      ? join(engineRunDir(repoDir, runId), 'tasks')
      : s.tasksDir;
  if (!dir || !existsSync(dir)) return null;
  try {
    const out = new Map<string, { content: string; dependencies: string[] }>();
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const t = JSON.parse(readFileSync(join(dir, f), 'utf8')) as TaskFile;
      if (typeof t.id !== 'string' || typeof t.content !== 'string') continue;
      out.set(t.id, { content: t.content, dependencies: t.dependencies ?? [] });
    }
    return out;
  } catch {
    return null;
  }
}

/** The tasks the engine merged whose merge commit is still on its branch (what `--resume` keeps too). */
async function engineMergedTasks(
  repoDir: string,
  s: EngineRunState,
): Promise<Set<string>> {
  const out = new Set<string>();
  if (!s.integrationBranch) return out;
  for (const [id, t] of Object.entries(s.tasks ?? {})) {
    if (t.status !== 'merged' || !t.mergeCommit) continue;
    try {
      await git(
        ['merge-base', '--is-ancestor', t.mergeCommit, s.integrationBranch],
        { cwd: repoDir },
      );
      out.add(id);
    } catch {
      // Not on the branch: the engine runs it again.
    }
  }
  return out;
}

/**
 * Whether the tasks the engine still has to do are exactly ours, with the same text and
 * dependencies. Otherwise resuming would run tasks we changed or dropped, or miss tasks we
 * want run (e.g. a continuation's answers added to a spec, or tasks dropped before).
 */
function sameOpenTasks(
  engineTasks: Map<string, { content: string; dependencies: string[] }>,
  merged: Set<string>,
  wanted: EngineTaskSpec[],
): boolean {
  const ours = wanted.filter((t) => !merged.has(t.engineTaskId));
  const open = [...engineTasks.keys()].filter((id) => !merged.has(id));
  if (ours.length !== open.length) return false;
  const key = (deps: string[]) => [...deps].sort().join('\n');
  return ours.every((t) => {
    const e = engineTasks.get(t.engineTaskId);
    return (
      e !== undefined &&
      e.content === taskContent(t) &&
      key(e.dependencies) === key(t.dependsOn)
    );
  });
}

/** A new engine run of `wanted` without the `keep` tasks (merged already), and without dependencies on them. */
function freshPlan(wanted: EngineTaskSpec[], keep: Set<string>): RepoPlan {
  const tasks = wanted.filter((t) => !keep.has(t.engineTaskId));
  const ids = new Set(tasks.map((t) => t.engineTaskId));
  return {
    kind: 'fresh',
    merged: wanted
      .filter((t) => keep.has(t.engineTaskId))
      .map((t) => t.engineTaskId),
    tasks: tasks.map((t) => ({
      ...t,
      dependsOn: t.dependsOn.filter((d) => ids.has(d)),
    })),
  };
}

/**
 * What an escalation is about: validation that keeps failing and an exhausted review are about the
 * code; an agent stops over the spec or the plan, and the tester over a case contradicting the spec.
 */
function escalationCategory(
  source: 'agent' | 'validation' | 'tester' | 'review',
): 'spec' | 'code' {
  return source === 'validation' || source === 'review' ? 'code' : 'spec';
}

interface RepoRun {
  repoDir: string;
  /** The repo's id in the run (every task of a repo run has the same). */
  runRepoId: string;
  name: string;
  /** The engine's run id (its folder name in `<repo>/.graph-execution/`). */
  runId: string;
  run: GeRun;
  finished: boolean;
  /** The test cases in this run's `test-plan.json`. */
  cases: EngineTestCase[];
  /** Their final verdicts, once the run ended. */
  results?: EngineCaseResult[];
  /** Set when an open `must` failure kept the result from being done. */
  notDoneReason?: string;
  /** How many `@review` escalations this engine run raised (the 2nd on spends the fix budget). */
  reviewEscalations: number;
}

interface Saved {
  runs: Record<string, string>;
}

export interface RealEngineOptions {
  /** The run's provider, the engine's `--provider` (default `claude`). */
  provider?: Provider;
  /** The run's light model: the model the engine's agents use. */
  model?: string;
  /** Overrides the package loader (tests mock `graph-execution-api.js` instead). */
  load?: typeof loadGraphExecution;
  /** Checks a multi-repo run's joint test cases; without one they're reported `blocked`. */
  jointTester?: JointTester;
  /** Fixes a failing joint case (up to `JOINT_FIX_ROUNDS` rounds); without one the first failure stands. */
  jointFixer?: JointFixer;
}

/** A failing joint case gets this many fix rounds (R9, the same as an end-to-end test). */
export const JOINT_FIX_ROUNDS = 3;

export class RealEngine implements EngineAdapter {
  constructor(private readonly opts: RealEngineOptions = {}) {}

  async start(opts: StartOpts): Promise<EngineHandle> {
    checkNoCrossRepoDeps(opts.tasks);
    const ge = await (this.opts.load ?? loadGraphExecution)();
    const handle = new RealEngineHandle(
      opts,
      this.opts.jointTester ?? null,
      this.opts.jointFixer ?? null,
    );
    await handle.begin(
      ge,
      this.opts.provider ?? 'claude',
      opts.model ?? this.opts.model,
    );
    return handle;
  }
}

class RealEngineHandle implements EngineHandle {
  readonly events = new AsyncQueue<EngineEvent>();
  private readonly tasks = new Map<
    string,
    EngineTaskSpec & { state: TaskState }
  >();
  private readonly steps = new StepTracker();
  private readonly runs: RepoRun[] = [];
  /** Our escalation id (a uuid, as the server wants) → the engine run and its `E<n>`. */
  private readonly escalations = new Map<
    string,
    { run: RepoRun; id: string; taskId: string }
  >();
  private finished = false;
  /** `idle` went out and nothing moved since (`maybeIdle`). */
  private idleSent = false;
  /** Joint cases (several repos): no engine run tests them, `runJointTests` does. */
  private untested: EngineTestCase[] = [];
  /** Their verdicts, once checked. */
  private jointResults: EngineCaseResult[] | null = null;
  private stopping = false;
  /** The engine's provider and model, for its agents' usage (set by `begin`). */
  private provider: Provider = 'claude';
  private model: string | undefined;
  private readonly abort = new AbortController();
  /** Relays each task's latest agent action to its activity line. */
  private readonly relay = new ActivityRelay((e) => this.emit(e));

  constructor(
    private readonly opts: StartOpts,
    private readonly jointTester: JointTester | null,
    private readonly jointFixer: JointFixer | null = null,
  ) {
    for (const t of opts.tasks)
      this.tasks.set(t.engineTaskId, {
        ...t,
        dependsOn: [...t.dependsOn],
        state: 'not_started',
      });
  }

  snapshotDir(): string {
    return this.opts.workdir;
  }

  async begin(
    ge: Awaited<ReturnType<typeof loadGraphExecution>>,
    provider: Provider,
    model: string | undefined,
  ): Promise<void> {
    this.provider = provider;
    this.model = model;
    const prd = this.opts.prd ?? '';
    const byRepo = new Map<string, EngineTaskSpec[]>();
    for (const t of this.opts.tasks)
      byRepo.set(t.repoDir, [...(byRepo.get(t.repoDir) ?? []), t]);
    const dirs = [...byRepo.keys()];
    const names = repoNames(dirs);
    const saved = this.load();
    const plans = new Map<string, RepoPlan>();
    for (const dir of dirs)
      plans.set(
        dir,
        await this.planRepo(dir, byRepo.get(dir)!, saved.runs[dir]),
      );
    // Merged tasks the engine won't run again (resumed: it holds them as merged; new run: left out).
    for (const plan of plans.values())
      for (const id of plan.merged) {
        const task = this.tasks.get(id);
        if (task) task.state = 'merged';
      }
    for (const id of this.opts.droppedTasks ?? []) {
      const task = this.tasks.get(id);
      if (task) task.state = 'dropped';
    }
    // A resumed engine run keeps its own task files and spec: rewriting them changes their hash,
    // and the engine then refuses to resume (`the task folder changed since the run started`).
    // A repo with nothing left to run gets no files (and no engine run).
    const tasksToWrite = (dir: string) => {
      const plan = plans.get(dir)!;
      return plan.kind === 'fresh' && plan.tasks.length > 0 ? plan.tasks : null;
    };
    const inputs: {
      repoDir: string;
      tasksDir: string;
      specPath: string;
      projectDir?: string;
      cases: EngineTestCase[];
    }[] = [];
    const cases = this.opts.testCases ?? [];
    const casesOf = (repoDir: string | null) =>
      cases.filter((c) => c.repoDir === repoDir);
    // A case for a repo without tasks has no engine run to test it.
    const orphans = cases.filter(
      (c) => c.repoDir !== null && !byRepo.has(c.repoDir),
    );
    if (orphans.length > 0)
      log.warn('test cases for repos without tasks are left out', {
        cases: orphans.map((c) => c.id),
      });

    if (dirs.length === 1) {
      const repoDir = dirs[0]!;
      const agents = join(repoDir, '.agents');
      // One repo has no joint phase: its plan takes the joint cases too.
      const own = cases.filter(
        (c) => c.repoDir === repoDir || c.repoDir === null,
      );
      const tasks = tasksToWrite(repoDir);
      if (tasks) {
        await writeTasks(join(agents, 'tasks'), tasks, own);
        await writeFile(join(agents, 'prd.md'), prd);
      }
      await excludeFromGit(repoDir, '/.agents/');
      inputs.push({
        repoDir,
        tasksDir: join(agents, 'tasks'),
        specPath: join(agents, 'prd.md'),
        cases: own,
      });
    } else if (dirs.length > 1) {
      const project = join(this.opts.workdir, 'project');
      await mkdir(join(project, 'repos'), { recursive: true });
      await mkdir(join(project, 'specs'), { recursive: true });
      const contract = this.opts.contract ?? prd;
      await writeFile(
        join(project, 'project.json'),
        `${JSON.stringify({ name: 'gx-run', repos: dirs.map((d) => ({ name: names.get(d)!, path: `repos/${names.get(d)!}` })) }, null, 2)}\n`,
      );
      await writeFile(join(project, 'contract.md'), contract);
      // The joint plan: its steps reach each repo through `repos/<name>`.
      await writeTestPlan(project, casesOf(null));
      this.untested = casesOf(null);
      for (const dir of dirs) {
        const name = names.get(dir)!;
        const link = join(project, 'repos', name);
        if (!(await lstat(link).catch(() => null)))
          await symlink(dir, link, 'dir');
        const spec = join(project, 'specs', `${name}.md`);
        const tasks = tasksToWrite(dir);
        if (tasks) {
          // The engine's feature runs judge each repo against its spec plus the contract.
          await writeFile(
            spec,
            `${prd.trim()}\n\n## Contract\n\n${contract.trim()}\n`,
          );
          await writeTasks(join(project, 'tasks', name), tasks, casesOf(dir));
        }
        inputs.push({
          repoDir: dir,
          tasksDir: join(project, 'tasks', name),
          specPath: spec,
          projectDir: project,
          cases: casesOf(dir),
        });
      }
    }

    // A repo whose tasks are all merged needs no engine run.
    const toStart = inputs.filter((input) => {
      const plan = plans.get(input.repoDir)!;
      return plan.kind === 'resume' || plan.tasks.length > 0;
    });
    // The agents run at once across every repo: split them, at least one per repo. A sliced run's
    // scheduler splits them across every live engine run (slice × repo) and gives each repo its own.
    const shares = splitAgents(this.opts.concurrency, toStart.length);
    const share = (i: number) =>
      this.opts.concurrencyByRepo?.get(toStart[i]!.repoDir) ?? shares[i]!;
    for (const [i, input] of toStart.entries()) {
      const name = names.get(input.repoDir)!;
      const plan = plans.get(input.repoDir)!;
      const resume = plan.kind === 'resume';
      const runId =
        plan.kind === 'resume'
          ? plan.runId
          : `gx-${name}-${uuidv7().slice(-12)}`;
      const run = await ge.startRun({
        workDir: input.repoDir,
        tasksDir: input.tasksDir,
        specPath: input.specPath,
        provider,
        concurrency: share(i),
        ...(model ? { model } : {}),
        resume,
        merge: false,
        escalation: true,
        ...(input.projectDir ? { projectDir: input.projectDir } : {}),
        runId,
        setup: this.opts.setups?.get(input.repoDir) ?? null,
        reviewers: resume ? null : (this.opts.reviewers?.get(input.repoDir) ?? null),
      });
      const runRepoId = byRepo.get(input.repoDir)![0]!.runRepoId;
      const repoRun: RepoRun = {
        repoDir: input.repoDir,
        runRepoId,
        name,
        runId,
        run,
        finished: false,
        cases: input.cases,
        reviewEscalations: 0,
      };
      this.runs.push(repoRun);
      saved.runs[input.repoDir] = runId;
      log.info('the engine started', {
        repo: name,
        runId,
        resume,
        tasks:
          plan.kind === 'fresh'
            ? plan.tasks.length
            : byRepo.get(input.repoDir)!.length,
      });
    }
    await this.persist(saved);
    for (const r of this.runs) void this.forward(r);
    if (this.runs.length === 0) this.finish();
  }

  /**
   * What to do with a repo's tasks, given the engine run it had before (`previous`, from a
   * restored work folder: a recovery or a continuation):
   * - **resume** it when it can go on and its tasks are the ones we want: the engine skips what
   *   it merged, and its final review covers the whole run's changes;
   * - otherwise start a **new** run: first the old run's merged work is brought onto the repo's
   *   branch (it lives only on the engine's branch until a run ends), then only the tasks that
   *   aren't merged run, so finished work is neither lost nor done twice.
   */
  private async planRepo(
    dir: string,
    tasks: EngineTaskSpec[],
    previous: string | undefined,
  ): Promise<RepoPlan> {
    const done = new Set(this.opts.doneTasks ?? []);
    const dropped = new Set(this.opts.droppedTasks ?? []);
    const wanted = tasks.filter((t) => !dropped.has(t.engineTaskId));
    const state =
      this.opts.resume && previous ? readEngineState(dir, previous) : null;
    if (!state) return freshPlan(wanted, done);

    const mergedInGit = await engineMergedTasks(dir, state);
    if (resumable(state)) {
      const engineTasks = readEngineTasks(dir, previous!, state);
      if (engineTasks && sameOpenTasks(engineTasks, mergedInGit, wanted)) {
        return {
          kind: 'resume',
          runId: previous!,
          merged: [...mergedInGit].filter((id) => done.has(id)),
        };
      }
    }
    // The old run can't go on (it finished, or our tasks changed): keep its work, run the rest.
    let broughtIn = false;
    if (state.integrationBranch) {
      try {
        await git(['merge', '--ff-only', '--quiet', state.integrationBranch], {
          cwd: dir,
        });
        broughtIn = true;
      } catch (err) {
        log.warn(
          'could not bring the earlier engine run’s work onto the branch',
          {
            dir,
            branch: state.integrationBranch,
            error: String(err),
          },
        );
      }
    }
    // Only work that is on the branch now counts as done; anything else runs again.
    const keep = broughtIn
      ? new Set([...done].filter((id) => mergedInGit.has(id)))
      : new Set<string>();
    log.info('starting a new engine run after an earlier one', {
      dir,
      previous,
      status: state.status,
      kept: keep.size,
    });
    return freshPlan(wanted, keep);
  }

  /* ---------------- Engine → adapter ---------------- */

  private async forward(r: RepoRun): Promise<void> {
    const runDir = r.run.runDir ?? join(r.repoDir, '.graph-execution', r.runId);
    const follower = new LogFollower(join(runDir, 'logs'), (l) => {
      if (!this.tasks.has(l.taskId)) return;
      this.emit({
        type: 'transcript_line',
        engineTaskId: l.taskId,
        line: { kind: 'agent', text: l.text, source: l.source },
      });
      this.relay.line(l.taskId, { text: l.text, source: l.source });
    });
    follower.start();
    try {
      for await (const e of r.run.events) await this.onEvent(r, e);
    } catch (err) {
      log.error('the engine’s events failed', {
        repo: r.name,
        error: String(err),
      });
      // A classified error (`bringIn` failing) ends the run phase with it, never a warning.
      if (err instanceof OursError) {
        follower.stop();
        this.finished = true;
        this.events.fail(err);
        return;
      }
    }
    follower.stop();
    if (!r.finished)
      await this.onEvent(r, {
        type: 'run_finished',
        status: null,
        exitCode: null,
        integrationBranch: null,
      });
  }

  private async onEvent(r: RepoRun, e: GeEvent): Promise<void> {
    switch (e.type) {
      case 'task_state': {
        const task = this.tasks.get(e.taskId);
        if (!task) return;
        const state: TaskState =
          e.status === 'removed' ? 'dropped' : STATE_MAP[e.status];
        if (task.state === state) return;
        const steps = statesBetween(task.state, state);
        task.state = state;
        if (state === 'merged' && e.baseSha && e.mergeCommit)
          await this.emitDiff(r, task.engineTaskId, e.baseSha, e.mergeCommit);
        let step: string | null = null;
        for (const s of steps) {
          this.emit({
            type: 'task_state',
            engineTaskId: task.engineTaskId,
            state: s,
          });
          step = this.steps.enter(task.engineTaskId, s);
          if (step)
            this.emit({
              type: 'task_activity',
              engineTaskId: task.engineTaskId,
              activity: step,
              step,
            });
        }
        if (!step)
          this.emit({
            type: 'task_activity',
            engineTaskId: task.engineTaskId,
            activity: ACTIVITY[state] ?? null,
          });
        // The agent's latest action is relayed after this step-level text (`Coding · Running …`).
        this.relay.setBase(
          task.engineTaskId,
          TERMINAL.includes(state) ? null : (step ?? ACTIVITY[state] ?? null),
        );
        this.maybeIdle();
        return;
      }
      case 'activity':
        if (this.tasks.has(e.taskId))
          this.emit({
            type: 'task_activity',
            engineTaskId: e.taskId,
            activity: e.text,
          });
        return;
      case 'metric': {
        const event = this.metricEvent(r, e.event);
        if (event) this.emit({ type: 'metric', event });
        return;
      }
      case 'task_failure': {
        const task = this.tasks.get(e.taskId);
        if (task)
          this.emit({
            type: 'task_failure',
            engineTaskId: task.engineTaskId,
            cause: e.cause,
            verdict: e.verdict,
          });
        return;
      }
      case 'engine_graph':
        this.emit({
          type: 'engine_graph',
          runRepoId: r.runRepoId,
          graph: e.graph,
        });
        return;
      case 'escalation': {
        const escalationId = uuidv7();
        this.escalations.set(escalationId, {
          run: r,
          id: e.escalationId,
          taskId: e.taskId,
        });
        const task = this.tasks.get(e.taskId);
        if (task && task.state !== 'escalated') {
          task.state = 'escalated';
          this.emit({
            type: 'task_state',
            engineTaskId: e.taskId,
            state: 'escalated',
          });
        }
        let reviewEscalation: 1 | 2 | undefined;
        if (e.taskId === '@review') {
          // The engine's record counts it (`autoEscalation`): that count survives a resume and
          // restarts with the review. Our own count is only the fallback for a record without it.
          r.reviewEscalations++;
          reviewEscalation =
            e.autoEscalation !== undefined
              ? e.autoEscalation >= 2
                ? 2
                : 1
              : r.reviewEscalations === 1
                ? 1
                : 2;
        }
        const questions = e.questions.map(
          (q) =>
            `${q.question}${q.suggestedOptions?.length ? ` (${q.suggestedOptions.join(' / ')})` : ''}`,
        );
        this.emit({
          type: 'escalation',
          escalationId,
          engineTaskId: e.taskId,
          category: escalationCategory(e.source),
          source: e.source,
          findings: e.findings ?? [],
          cases: e.cases ?? [],
          ...(reviewEscalation ? { reviewEscalation } : {}),
          // The engine's questions and its own report go to the arbiter, which writes the user's question.
          reason: e.reason,
          ...(questions.length ? { engineQuestions: questions } : {}),
          // The engine's report (findings, the fixer's summary) is its own words, not the spec.
          evidence: e.evidence.trim()
            ? [{ type: 'note', text: e.evidence }]
            : [],
        });
        this.maybeIdle();
        return;
      }
      case 'run_finished': {
        if (r.finished) return;
        r.finished = true;
        // The other repos' runs may all be waiting on the user now.
        this.maybeIdle();
        log.info('the engine run ended', {
          repo: r.name,
          status: e.status,
          exitCode: e.exitCode,
        });
        // Without its output a failed engine run is a bare exit code: keep the end of what it said.
        if (e.exitCode !== 0 && r.run.lastOutput?.trim()) {
          log.warn('the engine’s last output', {
            repo: r.name,
            output: r.run.lastOutput.trim().slice(-4000),
          });
        }
        this.readVerdicts(r, e.exitCode);
        this.readReviews(r);
        if (e.integrationBranch) await this.bringIn(r, e.integrationBranch);
        if (this.runs.every((x) => x.finished)) {
          try {
            await this.runJointTests();
          } catch (err) {
            if (!(err instanceof AiGaveUpError)) throw err;
            // The joint tester or fixer gave up waiting for the AI provider (`ai_unavailable`
            // went out): no verdicts and no `finished`; the slice stops until the run ends.
            log.warn('the joint tester gave up waiting for the AI provider', { step: err.step });
            this.finished = true;
            this.emit({ type: 'ai_unavailable' });
            this.events.end();
            return;
          }
          this.finish();
        }
        return;
      }
    }
  }

  /** Each reviewer's last report, sent to the server as `review_results`. */
  private readReviews(r: RepoRun): void {
    const runDir = r.run.runDir ?? join(r.repoDir, '.graph-execution', r.runId);
    try {
      this.emit({
        type: 'review_results',
        runRepoId: r.runRepoId,
        reviewers: readReviewResults(runDir, this.opts.reviewers?.get(r.repoDir) ?? null),
      });
    } catch (err) {
      log.warn('could not read the review results', { repo: r.name, error: String(err) });
    }
  }

  /** The run's final test-plan verdicts, and the repo not done when a `must` case failed in a run that didn't succeed. */
  private readVerdicts(r: RepoRun, exitCode: number | null): void {
    if (r.cases.length === 0) return;
    const runDir = r.run.runDir ?? join(r.repoDir, '.graph-execution', r.runId);
    try {
      r.results = readFinalVerdicts(runDir, r.cases);
    } catch (err) {
      log.warn('could not read the test plan’s verdicts', {
        repo: r.name,
        error: String(err),
      });
      r.results = r.cases.map((c) =>
        notChecked(c, 'The live tester’s verdicts couldn’t be read'),
      );
    }
    const failed = firstFailure(r.results);
    if (failed && exitCode !== 0) {
      r.notDoneReason = failureReason(failed);
      log.warn('a test case failed, the repo isn’t done', {
        repo: r.name,
        case: failed.id,
      });
    }
  }

  /**
   * The joint phase (several repos): every repo checked out at `<workdir>/joint/repos/<name>/` on
   * its branch (which has the engine's work), then the joint tester runs the joint cases from
   * `<workdir>/joint/`. A failing `must` case leaves every repo not done.
   */
  private async runJointTests(): Promise<void> {
    if (this.untested.length === 0 || this.jointResults) return;
    const cases = this.untested;
    const allDone = [...this.tasks.values()].every(
      (t) => t.state === 'merged' || t.state === 'dropped',
    );
    if (this.stopping) {
      this.jointResults = allBlocked(
        cases,
        'The run was stopped before the joint cases were checked',
      );
      return;
    }
    if (!allDone || this.runs.some((r) => r.notDoneReason)) {
      this.jointResults = allBlocked(
        cases,
        'Not run: a repo isn’t done, so the repos weren’t tested together',
      );
      return;
    }
    if (!this.jointTester) {
      this.jointResults = allBlocked(
        cases,
        'Not run: no joint tester is set up',
      );
      return;
    }
    const jointDir = join(this.opts.workdir, 'joint');
    const repos = this.runs.map((r) => ({ name: r.name, dir: r.repoDir }));
    const added: { repoDir: string; path: string }[] = [];
    try {
      await rm(jointDir, { recursive: true, force: true });
      await mkdir(join(jointDir, 'repos'), { recursive: true });
      for (const repo of repos) {
        const path = join(jointDir, 'repos', repo.name);
        await git(['worktree', 'add', '--detach', '--quiet', path, 'HEAD'], {
          cwd: repo.dir,
        });
        added.push({ repoDir: repo.dir, path });
      }
      const env: Record<string, string> = {};
      for (const repo of repos)
        Object.assign(env, this.opts.setups?.get(repo.dir)?.env ?? {});
      log.info('the joint tester starts', {
        repos: repos.map((x) => x.name),
        cases: cases.map((c) => c.id),
      });
      const spec = this.opts.contract ?? this.opts.prd ?? '';
      for (let round = 0; ; round++) {
        this.jointResults = await this.jointTester.test({
          jointDir,
          repos,
          cases,
          spec,
          env,
          signal: this.abort.signal,
        });
        const failures = this.jointResults.filter((c) => c.verdict === 'fail');
        if (
          failures.length === 0 ||
          !this.jointFixer ||
          round >= JOINT_FIX_ROUNDS ||
          this.stopping
        )
          break;
        log.info('a joint test case failed, a fix round starts', {
          round: round + 1,
          cases: failures.map((c) => c.id),
        });
        try {
          await this.jointFixer.fix({
            jointDir,
            repos,
            failures,
            spec,
            env,
            signal: this.abort.signal,
          });
          // The fix is committed in each joint checkout: bring it onto the repo's branch.
          for (const repo of repos) {
            const sha = (
              await git(['rev-parse', 'HEAD'], {
                cwd: join(jointDir, 'repos', repo.name),
              })
            ).trim();
            await git(['merge', '--ff-only', '--quiet', sha], { cwd: repo.dir });
          }
        } catch (err) {
          if (err instanceof AiGaveUpError) throw err;
          // The failing verdicts stand: no repo is done.
          log.warn('a joint fix round failed', { round: round + 1, error: String(err) });
          break;
        }
      }
    } catch (err) {
      if (err instanceof AiGaveUpError) throw err;
      log.warn('the joint test could not run', { error: String(err) });
      this.jointResults = allBlocked(
        cases,
        'The joint test couldn’t be set up',
      );
    } finally {
      for (const w of added) {
        await git(['worktree', 'remove', '--force', w.path], {
          cwd: w.repoDir,
        }).catch((err: unknown) =>
          log.warn('could not remove a joint worktree', {
            path: w.path,
            error: String(err),
          }),
        );
      }
      await rm(jointDir, { recursive: true, force: true }).catch(() => {});
    }
    const failed = firstFailure(this.jointResults);
    if (failed) {
      log.warn('a joint test case failed, no repo is done', {
        case: failed.id,
      });
      for (const r of this.runs) r.notDoneReason ??= failureReason(failed);
    }
  }

  private async emitDiff(
    r: RepoRun,
    engineTaskId: string,
    base: string,
    head: string,
  ): Promise<void> {
    try {
      const files = parseNumstat(
        await git(['diff', '--numstat', base, head], { cwd: r.repoDir }),
      );
      this.emit({
        type: 'task_diff',
        engineTaskId,
        linesAdded: files.reduce((n, f) => n + f.added, 0),
        linesDeleted: files.reduce((n, f) => n + f.deleted, 0),
        files,
      });
    } catch (err) {
      log.warn('could not read a merged task’s diff', {
        engineTaskId,
        error: String(err),
      });
    }
  }

  /** Fast-forwards the repo's branch to the engine's integration branch (the run used `--no-merge`). */
  private async bringIn(r: RepoRun, branch: string): Promise<void> {
    try {
      await git(['merge', '--ff-only', '--quiet', branch], { cwd: r.repoDir });
    } catch (err) {
      // The work is not on the repo's branch: the run can't go on (R9).
      throw new OursError(
        `Could not bring the engine's work onto ${r.name}'s branch: ${String(err)}`,
        'bring_in',
        { cause: err },
      );
    }
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    for (const t of this.tasks.values()) {
      if (TERMINAL.includes(t.state)) continue;
      t.state = 'not_done';
      this.emit({
        type: 'task_state',
        engineTaskId: t.engineTaskId,
        state: 'not_done',
      });
    }
    const notDone = [...this.tasks.values()]
      .filter((t) => t.state === 'not_done')
      .map((t) => t.engineTaskId);
    const planned =
      this.runs.some((r) => r.cases.length > 0) || this.untested.length > 0;
    const testPlan: EngineCaseResult[] = [
      ...this.runs.flatMap(
        (r) =>
          r.results ??
          r.cases.map((c) =>
            notChecked(c, 'The engine run ended before the live tester ran'),
          ),
      ),
      ...(this.jointResults ??
        this.untested.map((c) =>
          notChecked(c, 'The run ended before the joint cases were checked'),
        )),
    ];
    const notDoneRepos = this.runs.flatMap((r) =>
      r.notDoneReason ? [{ repoDir: r.repoDir, reason: r.notDoneReason }] : [],
    );
    this.emit({
      type: 'finished',
      notDone,
      ...(planned ? { testPlan } : {}),
      ...(notDoneRepos.length ? { notDoneRepos } : {}),
    });
    this.events.end();
  }

  /* ---------------- Adapter → engine ---------------- */

  async resolve(escalationId: string, res: Resolution): Promise<void> {
    const esc = this.escalations.get(escalationId);
    if (!esc) throw new Error(`Unknown escalation ${escalationId}`);
    try {
      await esc.run.run.applyResolution(esc.id, this.toEngine(esc, res));
    } catch (err) {
      // The engine refused it (e.g. `fix_budget_spent`): the escalation stays open to be resolved again.
      log.warn('the engine refused a resolution', {
        repo: esc.run.name,
        escalation: esc.id,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    this.escalations.delete(escalationId);
    // The engine goes on: the next time everything is blocked, `idle` goes out again.
    this.idleSent = false;
  }

  /**
   * Sends `idle` once nothing can move without the user (as the fake engine does): every engine
   * run still going has an open escalation, and each of its unfinished tasks is escalated or waits
   * on an escalated one. The server then stops counting compute while the question is open.
   */
  private maybeIdle(): void {
    const going = this.runs.filter((r) => !r.finished);
    const escalatedRuns = new Set(
      [...this.escalations.values()].map((e) => e.run),
    );
    const blocked =
      going.length > 0 &&
      going.every(
        (r) =>
          escalatedRuns.has(r) &&
          [...this.tasks.values()]
            .filter(
              (t) => t.runRepoId === r.runRepoId && !TERMINAL.includes(t.state),
            )
            .every((t) => this.waitsOnEscalation(t)),
      );
    if (!blocked) {
      this.idleSent = false;
      return;
    }
    if (this.idleSent) return;
    this.idleSent = true;
    this.emit({ type: 'idle' });
  }

  private waitsOnEscalation(
    task: EngineTaskSpec & { state: TaskState },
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

  private toEngine(
    esc: { run: RepoRun; taskId: string },
    res: Resolution,
  ): GeResolution {
    if (res.kind === 'continue')
      return {
        type: 'continue',
        guidance: res.guidance,
        ...(res.waive?.length ? { waive: [...res.waive] } : {}),
      };
    if (res.kind === 'stop') return { type: 'abort' };
    if (res.kind === 'drop') {
      // Dependents of a removed task must go too, or the graph would point at a missing task.
      const doomed = this.withDependents(
        res.engineTaskIds.length ? res.engineTaskIds : [esc.taskId],
      );
      return {
        type: 'change',
        guidance: 'These tasks were dropped from the run.',
        removeTaskIds: doomed,
      };
    }
    const add: { id: string; content: string; dependencies: string[] }[] = [];
    const edit: { id: string; content?: string; dependencies?: string[] }[] =
      [];
    const remove: string[] = [];
    for (const { op, task } of res.planChanges) {
      if (op === 'add') {
        if (this.tasks.has(task.engineTaskId)) continue;
        const repoDir = task.repoDir ?? esc.run.repoDir;
        if (repoDir !== esc.run.repoDir) {
          throw new Error(
            `Task ${task.engineTaskId} would be added to another repo than the escalated task's; the engine can't do that in this resolution`,
          );
        }
        const spec: EngineTaskSpec = {
          engineTaskId: task.engineTaskId,
          runRepoId:
            task.runRepoId ?? this.tasks.get(esc.taskId)?.runRepoId ?? '',
          repoDir,
          title: task.title ?? `Task ${task.engineTaskId}`,
          spec: task.spec ?? '',
          dependsOn: [...(task.dependsOn ?? [])],
        };
        checkNoCrossRepoDeps([...this.tasks.values(), spec]);
        this.tasks.set(spec.engineTaskId, { ...spec, state: 'not_started' });
        add.push({
          id: spec.engineTaskId,
          content: taskContent(spec),
          dependencies: spec.dependsOn,
        });
      } else if (op === 'edit') {
        const existing = this.tasks.get(task.engineTaskId);
        if (!existing) continue;
        if (task.title !== undefined) existing.title = task.title;
        if (task.spec !== undefined) existing.spec = task.spec;
        if (task.dependsOn !== undefined)
          existing.dependsOn = [...task.dependsOn];
        edit.push({
          id: existing.engineTaskId,
          ...(task.title !== undefined || task.spec !== undefined
            ? { content: taskContent(existing) }
            : {}),
          ...(task.dependsOn !== undefined
            ? { dependencies: [...task.dependsOn] }
            : {}),
        });
      } else {
        remove.push(task.engineTaskId);
      }
    }
    return {
      type: 'change',
      ...(add.length ? { addTasks: add } : {}),
      ...(edit.length ? { editTasks: edit } : {}),
      ...(remove.length ? { removeTaskIds: remove } : {}),
    };
  }

  /** The tasks and everything that depends on them, without the merged ones. */
  private withDependents(ids: string[]): string[] {
    const out = new Set(ids.filter((id) => this.tasks.has(id)));
    let grew = true;
    while (grew) {
      grew = false;
      for (const t of this.tasks.values()) {
        if (!out.has(t.engineTaskId) && t.dependsOn.some((d) => out.has(d))) {
          out.add(t.engineTaskId);
          grew = true;
        }
      }
    }
    return [...out].filter((id) => this.tasks.get(id)?.state !== 'merged');
  }

  async hardStop(): Promise<void> {
    this.stopping = true;
    this.abort.abort();
    await Promise.all(
      this.runs.filter((r) => !r.finished).map((r) => r.run.abort()),
    );
  }

  /* ---------------- Helpers ---------------- */

  /**
   * The runner event of an engine metric (run metrics): an agent's usage, or a task's merge into
   * the engine's integration branch, keyed by engine run and task so a resumed run's merge
   * replaces it. A task the plan doesn't know is sent without its id.
   */
  private metricEvent(r: RepoRun, e: EngineOutputEvent): MetricEvent | null {
    const known = (id: string | undefined) =>
      id !== undefined && this.tasks.has(id) ? { engineTaskId: id } : {};
    if (e.type === 'agent_usage') {
      const u = e.usage;
      return {
        type: 'agent_usage',
        key: `engine:${uuidv7()}`,
        role: e.role,
        source: 'engine',
        provider: this.provider,
        model: u.model ?? this.model ?? null,
        ...known(e.taskId),
        runRepoId: r.runRepoId,
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        cacheReadTokens: u.cacheReadTokens,
        cacheWriteTokens: u.cacheWriteTokens,
        costUsd: u.costUsd,
        durationMs: u.durationMs,
        turns: u.turns,
        ok: !u.isError,
      };
    }
    return {
      type: 'merge_recorded',
      key: `engine:${r.runId}:${e.taskId}`,
      kind: 'task_into_integration',
      runRepoId: r.runRepoId,
      ...known(e.taskId),
      sourceRef: null,
      targetRef: null,
      conflicted: e.conflicted,
      conflictedFiles: e.conflictedFiles.slice(0, 500),
      outcome: e.outcome,
      resolverAttempts: Math.min(100, e.resolverAttempts),
      detail: e.detail === null ? null : e.detail.slice(0, 2000),
      ...(e.startedAt ? { startedAt: e.startedAt.toISOString() } : {}),
      finishedAt: e.finishedAt.toISOString(),
    };
  }

  private emit(e: EngineEvent): void {
    this.events.push(e);
  }

  private load(): Saved {
    const path = join(this.opts.workdir, STATE_FILE);
    if (!this.opts.resume || !existsSync(path)) return { runs: {} };
    try {
      return {
        runs: {},
        ...(JSON.parse(readFileSync(path, 'utf8')) as Partial<Saved>),
      };
    } catch {
      return { runs: {} };
    }
  }

  private async persist(saved: Saved): Promise<void> {
    await mkdir(this.opts.workdir, { recursive: true });
    await writeFile(
      join(this.opts.workdir, STATE_FILE),
      JSON.stringify(saved, null, 2),
    );
  }
}
