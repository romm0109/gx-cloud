import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../test/helpers.js';
import {
  ESCALATION_UNSUPPORTED,
  EscalationUnsupportedError,
  loadGraphExecution,
  type GeEvent,
  type GeRun,
  type GeRunOptions,
} from './graph-execution-api.js';
import { AsyncQueue } from './queue.js';
import { createEngine } from './index.js';
import { RealEngine, statesBetween } from './real-engine.js';
import type {
  EngineEvent,
  EngineHandle,
  EngineTaskSpec,
  EngineTestCase,
  JointTester,
} from './types.js';
import { testPlanFileProblems, validateTasksDir } from './validate-tasks.js';

vi.mock('./graph-execution-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./graph-execution-api.js')>()),
  loadGraphExecution: vi.fn(),
}));

interface FakeRun {
  opts: GeRunOptions;
  events: AsyncQueue<GeEvent>;
  applyResolution: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  state: ReturnType<typeof vi.fn>;
}

let runs: FakeRun[];
let t: ReturnType<typeof tempDir>;

beforeEach(() => {
  t = tempDir();
  for (const r of ['a', 'b'])
    mkdirSync(join(t.dir, 'repos', 'acme', r), { recursive: true });
  runs = [];
  vi.mocked(loadGraphExecution).mockResolvedValue({
    startRun: async (opts) => {
      const run: FakeRun = {
        opts,
        events: new AsyncQueue<GeEvent>(),
        applyResolution: vi.fn(async () => {}),
        abort: vi.fn(async () => {}),
        state: vi.fn(async () => ({})),
      };
      runs.push(run);
      return run as unknown as GeRun;
    },
  });
});
afterEach(() => t.cleanup());

function task(
  id: string,
  repo: 'a' | 'b',
  dependsOn: string[] = [],
): EngineTaskSpec {
  return {
    engineTaskId: id,
    runRepoId: `repo-${repo}`,
    repoDir: join(t.dir, 'repos', 'acme', repo),
    title: `Task ${id}`,
    spec: `Do part ${id}.`,
    dependsOn,
  };
}

async function start(
  tasks: EngineTaskSpec[],
  extra: {
    concurrency?: number;
    resume?: boolean;
    doneTasks?: string[];
    testCases?: EngineTestCase[];
    jointTester?: JointTester;
  } = {},
): Promise<EngineHandle> {
  return new RealEngine({
    model: 'claude-sonnet-5-5',
    ...(extra.jointTester ? { jointTester: extra.jointTester } : {}),
  }).start({
    tasks,
    ...(extra.testCases ? { testCases: extra.testCases } : {}),
    concurrency: extra.concurrency ?? 3,
    workdir: t.dir,
    resume: extra.resume ?? false,
    ...(extra.doneTasks ? { doneTasks: extra.doneTasks } : {}),
    scenario: null,
    prd: '# The PRD\n\nBuild it.',
  });
}

/** Reads events until `n` have arrived (or the stream ends). */
async function take(handle: EngineHandle, n: number): Promise<EngineEvent[]> {
  const out: EngineEvent[] = [];
  const it = handle.events[Symbol.asyncIterator]();
  while (out.length < n) {
    const r = await it.next();
    if (r.done) break;
    out.push(r.value);
  }
  return out;
}

function testCase(
  id: string,
  repo: 'a' | 'b' | 'joint',
): EngineTestCase {
  return {
    id,
    title: `Case ${id}`,
    steps:
      repo === 'joint'
        ? ['cd repos/a && npm start', 'cd repos/b && npm start']
        : ['npm start', 'Open /items'],
    expected: 'The list shows the item',
    repoDir: repo === 'joint' ? null : join(t.dir, 'repos', 'acme', repo),
  };
}

const planCase = (c: EngineTestCase) => ({
  id: c.id,
  title: c.title,
  steps: c.steps,
  expected: c.expected,
  priority: 'must',
});

describe('RealEngine test plans', () => {
  const readPlan = (dir: string) =>
    JSON.parse(readFileSync(join(dir, 'test-plan.json'), 'utf8')) as unknown;

  it('writes one repo’s cases, joint ones included, to .agents/tasks/test-plan.json', async () => {
    const cases = [testCase('TP-1', 'a'), testCase('TP-2', 'joint')];
    await start([task('1', 'a')], { testCases: cases });
    const dir = join(t.dir, 'repos', 'acme', 'a', '.agents', 'tasks');
    expect(readPlan(dir)).toEqual({ cases: cases.map(planCase) });
    expect(validateTasksDir(dir)).toMatchObject({
      ok: true,
      problems: [],
      tasks: 1,
    });
  });

  it('writes each repo’s cases to its task folder and the joint ones to project/test-plan.json', async () => {
    const cases = [
      testCase('TP-1', 'a'),
      testCase('TP-2', 'b'),
      testCase('TP-3', 'joint'),
      testCase('TP-4', 'a'),
    ];
    await start([task('1', 'a'), task('2', 'b')], { testCases: cases });
    const project = join(t.dir, 'project');
    expect(readPlan(join(project, 'tasks', 'a'))).toEqual({
      cases: [planCase(cases[0]!), planCase(cases[3]!)],
    });
    expect(readPlan(join(project, 'tasks', 'b'))).toEqual({
      cases: [planCase(cases[1]!)],
    });
    expect(readPlan(project)).toEqual({ cases: [planCase(cases[2]!)] });
    for (const name of ['a', 'b'])
      expect(validateTasksDir(join(project, 'tasks', name))).toMatchObject({
        ok: true,
        problems: [],
      });
    expect(testPlanFileProblems(project)).toEqual([]);
    // The joint steps reach the repos through `repos/<name>`.
    expect(existsSync(join(project, 'repos', 'a'))).toBe(true);
  });

  it('writes no file for a folder with no cases', async () => {
    await start([task('1', 'a'), task('2', 'b')], {
      testCases: [testCase('TP-1', 'b')],
    });
    const project = join(t.dir, 'project');
    expect(existsSync(join(project, 'tasks', 'a', 'test-plan.json'))).toBe(
      false,
    );
    expect(existsSync(join(project, 'tasks', 'b', 'test-plan.json'))).toBe(
      true,
    );
    expect(existsSync(join(project, 'test-plan.json'))).toBe(false);
  });

  it('writes no test plan at all without cases, as before', async () => {
    await start([task('1', 'a')]);
    const dir = join(t.dir, 'repos', 'acme', 'a', '.agents', 'tasks');
    expect(readdirSync(dir)).toEqual(['1.json']);
    expect(runs).toHaveLength(1);
    await start([task('1', 'a'), task('2', 'b')], { testCases: [] });
    const project = join(t.dir, 'project');
    expect(readdirSync(join(project, 'tasks', 'a'))).toEqual(['1.json']);
    expect(existsSync(join(project, 'test-plan.json'))).toBe(false);
  });

  it('refuses cases graph-execution would refuse', async () => {
    const bad = { ...testCase('TP-1', 'a'), steps: [] };
    await expect(start([task('1', 'a')], { testCases: [bad] })).rejects.toThrow(
      /steps: must be a non-empty array/,
    );
  });

  it('sets every case to `must`, which graph-execution requires', async () => {
    await start([task('1', 'a')], {
      testCases: [testCase('TP-1', 'a'), testCase('TP-2', 'joint')],
    });
    const dir = join(t.dir, 'repos', 'acme', 'a', '.agents', 'tasks');
    const plan = readPlan(dir) as { cases: { priority: unknown }[] };
    expect(plan.cases.map((c) => c.priority)).toEqual(['must', 'must']);
  });

  it('refuses a test-plan.json case without a priority, as graph-execution does', () => {
    const dir = join(t.dir, 'no-priority');
    mkdirSync(dir, { recursive: true });
    const { priority: _p, ...noPriority } = planCase(testCase('TP-1', 'a'));
    writeFileSync(
      join(dir, 'test-plan.json'),
      JSON.stringify({ cases: [noPriority, { ...noPriority, id: 'TP-2', priority: 'could' }] }),
    );
    expect(testPlanFileProblems(dir)).toEqual([
      'test-plan.json: invalid test plan: cases.0.priority: must be "must" or "should"; cases.1.priority: must be "must" or "should"',
    ]);
  });
});

describe('RealEngine test-plan verdicts', () => {
  /** Writes the fixture tester report of `run` for `round`, as graph-execution does. */
  const report = (
    run: FakeRun,
    round: number,
    cases: unknown[],
    notes?: string[],
  ) => {
    const dir = join(
      run.opts.workDir,
      '.graph-execution',
      run.opts.runId!,
      'reports',
      `round${round}`,
    );
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'tester.json'),
      JSON.stringify({
        round,
        reviewer: 'tester',
        findings: [],
        cases,
        ...(notes ? { notes } : {}),
      }),
    );
  };
  const finished = async (handle: EngineHandle) => {
    const events: EngineEvent[] = [];
    for await (const e of handle.events) events.push(e);
    return events.find((e) => e.type === 'finished');
  };

  it('reads the last round’s verdicts and reports the repo not done for an open failure', async () => {
    const a = join(t.dir, 'repos', 'acme', 'a');
    const cases = [
      testCase('TP-1', 'a'),
      testCase('TP-2', 'a'),
      testCase('TP-3', 'joint'),
    ];
    const handle = await start([task('1', 'a')], { testCases: cases });
    const run = runs[0]!;
    report(run, 0, [
      { id: 'TP-1', verdict: 'fail' },
      { id: 'TP-2', verdict: 'fail' },
      { id: 'TP-3', verdict: 'fail' },
    ]);
    report(run, 3, [
      { id: 'TP-1', verdict: 'pass', evidence: 'GET /items lists it' },
      { id: 'TP-2', verdict: 'fail', evidence: 'POST /items returned 500' },
      { id: 'TP-3', verdict: 'blocked', evidence: 'The web app did not start' },
    ]);
    run.events.push({ type: 'task_state', taskId: '1', status: 'merged' });
    run.events.push({
      type: 'run_finished',
      status: 'failed',
      exitCode: 1,
      integrationBranch: null,
    });
    run.events.end();
    expect(await finished(handle)).toEqual({
      type: 'finished',
      notDone: [],
      testPlan: [
        {
          id: 'TP-1',
          title: 'Case TP-1',
          repoDir: a,
          verdict: 'pass',
          note: 'GET /items lists it',
        },
        {
          id: 'TP-2',
          title: 'Case TP-2',
          repoDir: a,
          verdict: 'fail',
          note: 'POST /items returned 500',
        },
        {
          id: 'TP-3',
          title: 'Case TP-3',
          repoDir: null,
          verdict: 'blocked',
          note: 'The web app did not start',
        },
      ],
      notDoneRepos: [
        {
          repoDir: a,
          reason:
            'Test case TP-2 failed: Case TP-2 (POST /items returned 500)',
        },
      ],
    });
  });

  it('counts a case without a verdict as blocked, and a failure leaves the repo not done', async () => {
    const handle = await start([task('1', 'a')], {
      testCases: [testCase('TP-1', 'a'), testCase('TP-2', 'a')],
    });
    const run = runs[0]!;
    report(
      run,
      0,
      [{ id: 'TP-1', verdict: 'fail' }],
      ['live test not performed: the app did not boot'],
    );
    run.events.push({
      type: 'run_finished',
      status: 'failed',
      exitCode: 1,
      integrationBranch: null,
    });
    run.events.end();
    const e = await finished(handle);
    expect(e).toMatchObject({
      testPlan: [
        { id: 'TP-1', verdict: 'fail' },
        {
          id: 'TP-2',
          verdict: 'blocked',
          note: 'live test not performed: the app did not boot',
        },
      ],
    });
    expect(e?.notDoneRepos).toEqual([
      expect.objectContaining({ reason: expect.stringContaining('Test case TP-1 failed') }),
    ]);
  });

  it('reports every case blocked when the tester never reported, and the joint cases as not run while a repo isn’t done', async () => {
    const handle = await start([task('1', 'a'), task('2', 'b')], {
      testCases: [
        testCase('TP-1', 'a'),
        testCase('TP-2', 'b'),
        testCase('TP-3', 'joint'),
      ],
    });
    report(runs[1]!, 0, [{ id: 'TP-2', verdict: 'pass' }]);
    for (const run of runs) {
      run.events.push({
        type: 'run_finished',
        status: 'done',
        exitCode: 0,
        integrationBranch: null,
      });
      run.events.end();
    }
    const e = await finished(handle);
    expect(e).toMatchObject({
      testPlan: [
        {
          id: 'TP-1',
          verdict: 'blocked',
          note: 'The live tester didn’t check it',
        },
        { id: 'TP-2', verdict: 'pass' },
        {
          id: 'TP-3',
          verdict: 'blocked',
          note: expect.stringContaining('a repo isn’t done'),
        },
      ],
    });
    expect(e).not.toHaveProperty('notDoneRepos');
  });

  describe('the joint phase', () => {
    const gitInit = (dir: string) => {
      const g = (...args: string[]) =>
        execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
      g('init', '-q', '-b', 'main');
      writeFileSync(join(dir, 'README.md'), `# ${dir}\n`);
      g('add', '.');
      g(
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        'commit',
        '-q',
        '-m',
        'init',
      );
    };
    const finishBoth = () => {
      for (const [i, run] of runs.entries()) {
        run.events.push({
          type: 'task_state',
          taskId: String(i + 1),
          status: 'merged',
        });
        run.events.push({
          type: 'run_finished',
          status: 'done',
          exitCode: 0,
          integrationBranch: null,
        });
        run.events.end();
      }
    };

    it('tests the joint cases once every repo is done, from a folder with each repo at repos/<name>', async () => {
      for (const r of ['a', 'b']) gitInit(join(t.dir, 'repos', 'acme', r));
      const seen: string[] = [];
      const jointTester: JointTester = {
        test: vi.fn<JointTester['test']>(async (input) => {
          for (const r of input.repos)
            seen.push(
              readFileSync(
                join(input.jointDir, 'repos', r.name, 'README.md'),
                'utf8',
              ),
            );
          return input.cases.map((c) => ({
            id: c.id,
            title: c.title,
                      repoDir: null,
            verdict: 'pass' as const,
            note: 'Checkout works',
          }));
        }),
      };
      const handle = await start([task('1', 'a'), task('2', 'b')], {
        testCases: [testCase('TP-1', 'a'), testCase('TP-2', 'joint')],
        jointTester,
      });
      report(runs[0]!, 0, [{ id: 'TP-1', verdict: 'pass' }]);
      finishBoth();
      const e = await finished(handle);
      expect(jointTester.test).toHaveBeenCalledOnce();
      expect(
        vi.mocked(jointTester.test).mock.calls[0]![0].cases.map((c) => c.id),
      ).toEqual(['TP-2']);
      expect(seen).toHaveLength(2);
      expect(e).toMatchObject({
        testPlan: [
          { id: 'TP-1', verdict: 'pass' },
          { id: 'TP-2', verdict: 'pass', note: 'Checkout works' },
        ],
      });
      expect(e).not.toHaveProperty('notDoneRepos');
      // The joint worktrees are gone.
      expect(existsSync(join(t.dir, 'joint'))).toBe(false);
      const worktrees = execFileSync('git', ['worktree', 'list'], {
        cwd: join(t.dir, 'repos', 'acme', 'a'),
        encoding: 'utf8',
      });
      expect(worktrees.trim().split('\n')).toHaveLength(1);
    });

    it('leaves every repo not done when a joint case fails', async () => {
      for (const r of ['a', 'b']) gitInit(join(t.dir, 'repos', 'acme', r));
      const jointTester: JointTester = {
        test: async (input) =>
          input.cases.map((c) => ({
            id: c.id,
            title: c.title,
                      repoDir: null,
            verdict: 'fail' as const,
            note: 'Checkout returned 500',
          })),
      };
      const handle = await start([task('1', 'a'), task('2', 'b')], {
        testCases: [testCase('TP-1', 'joint')],
        jointTester,
      });
      finishBoth();
      const e = await finished(handle);
      const reason =
        'Test case TP-1 failed: Case TP-1 (Checkout returned 500)';
      expect(e).toMatchObject({
        testPlan: [{ id: 'TP-1', verdict: 'fail' }],
        notDoneRepos: [
          { repoDir: join(t.dir, 'repos', 'acme', 'a'), reason },
          { repoDir: join(t.dir, 'repos', 'acme', 'b'), reason },
        ],
      });
    });

    it('reports the joint cases blocked when the checkouts can’t be made', async () => {
      const jointTester: JointTester = { test: vi.fn() };
      const handle = await start([task('1', 'a'), task('2', 'b')], {
        testCases: [testCase('TP-1', 'joint')],
        jointTester,
      });
      finishBoth();
      const e = await finished(handle);
      expect(jointTester.test).not.toHaveBeenCalled();
      expect(e).toMatchObject({
        testPlan: [
          {
            id: 'TP-1',
            verdict: 'blocked',
            note: 'The joint test couldn’t be set up',
          },
        ],
      });
      expect(e).not.toHaveProperty('notDoneRepos');
    });
  });

  it('sends no testPlan without cases', async () => {
    const handle = await start([task('1', 'a')]);
    runs[0]!.events.push({ type: 'task_state', taskId: '1', status: 'merged' });
    runs[0]!.events.push({
      type: 'run_finished',
      status: 'done',
      exitCode: 0,
      integrationBranch: null,
    });
    runs[0]!.events.end();
    expect(await finished(handle)).toEqual({ type: 'finished', notDone: [] });
  });
});

describe('RealEngine', () => {
  it('forwards each repo run’s graph as engine_graph with that repo’s runRepoId', async () => {
    const handle = await start([task('1', 'a'), task('2', 'b')]);
    const graph = {
      nodes: [{ id: '2', title: 'Task 2', status: 'running', startedAt: 5 }],
      edges: [],
    };
    runs[1]!.events.push({ type: 'engine_graph', graph });
    runs[0]!.events.push({
      type: 'engine_graph',
      graph: { nodes: [], edges: [] },
    });
    expect(await take(handle, 2)).toEqual([
      { type: 'engine_graph', runRepoId: 'repo-b', graph },
      {
        type: 'engine_graph',
        runRepoId: 'repo-a',
        graph: { nodes: [], edges: [] },
      },
    ]);
  });

  it('hands each repo its own setup for the engine config', async () => {
    const spec = {
      runtime: {},
      install: ['pnpm i'],
      build: ['pnpm build'],
      lint: [],
      test: [],
      env: {},
      secrets: [],
    };
    await new RealEngine().start({
      tasks: [task('1', 'a'), task('2', 'b')],
      concurrency: 2,
      workdir: t.dir,
      resume: false,
      scenario: null,
      setups: new Map([
        [join(t.dir, 'repos', 'acme', 'a'), { spec, baselineFailures: [] }],
      ]),
    });
    expect(runs.map((r) => [r.opts.workDir, r.opts.setup])).toEqual([
      [join(t.dir, 'repos', 'acme', 'a'), { spec, baselineFailures: [] }],
      [join(t.dir, 'repos', 'acme', 'b'), null],
    ]);
  });

  it('hands each repo its reviewers snapshot on a fresh start, and emits review_results at the end', async () => {
    const dirA = join(t.dir, 'repos', 'acme', 'a');
    const file = { reviewers: [{ id: 'security', name: 'Security', blockAt: 'never' }] };
    const handle = await new RealEngine().start({
      tasks: [task('1', 'a'), task('2', 'b')],
      concurrency: 2,
      workdir: t.dir,
      resume: false,
      scenario: null,
      reviewers: new Map([[dirA, file]]),
    });
    expect(runs.map((r) => (r.opts as { reviewers?: unknown }).reviewers)).toEqual([file, null]);
    runs[0]!.events.push({ type: 'task_state', taskId: '1', status: 'merged' });
    runs[0]!.events.push({ type: 'run_finished', status: 'done', exitCode: 0, integrationBranch: null });
    runs[0]!.events.end();
    const seen: unknown[] = [];
    for await (const e of handle.events) {
      seen.push(e);
      if ((e as { type: string }).type === 'review_results') break;
    }
    expect(seen.at(-1)).toEqual({
      type: 'review_results',
      runRepoId: 'repo-a',
      reviewers: [
        { id: 'security', name: 'Security', block: 'advice', status: 'not_performed', summary: null, findings: [] },
      ],
    });
  });

  it('writes one repo’s tasks in the to-tasks format and starts the engine on them', async () => {
    await start([task('1', 'a'), task('2', 'a', ['1'])]);
    const repo = join(t.dir, 'repos', 'acme', 'a');
    const dir = join(repo, '.agents', 'tasks');
    expect(readdirSync(dir).sort()).toEqual(['1.json', '2.json']);
    expect(JSON.parse(readFileSync(join(dir, '2.json'), 'utf8'))).toEqual({
      id: '2',
      content: '# Task 2\n\nDo part 2.\n',
      dependencies: ['1'],
    });
    expect(validateTasksDir(dir)).toMatchObject({
      ok: true,
      tasks: 2,
      layers: 2,
    });
    expect(readFileSync(join(repo, '.agents', 'prd.md'), 'utf8')).toContain(
      'Build it.',
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]!.opts).toMatchObject({
      workDir: repo,
      tasksDir: dir,
      specPath: join(repo, '.agents', 'prd.md'),
      provider: 'claude',
      concurrency: 3,
      model: 'claude-sonnet-5-5',
      resume: false,
      merge: false,
      escalation: true,
    });
  });

  it('createEngine starts the engine with the run’s provider and light model', async () => {
    const engine = createEngine(
      { ENGINE: 'real' },
      {
        provider: 'claude',
        strongModel: 'claude-opus-5-5',
        lightModel: 'claude-haiku-5-5',
      },
    );
    await engine.start({
      tasks: [task('1', 'a')],
      concurrency: 1,
      workdir: t.dir,
      resume: false,
      scenario: null,
      prd: '# The PRD\n\nBuild it.',
    });
    expect(runs[0]!.opts).toMatchObject({
      provider: 'claude',
      model: 'claude-haiku-5-5',
    });
  });

  it('createEngine starts the engine with --provider codex and the light model on a Codex run', async () => {
    const engine = createEngine(
      { ENGINE: 'real' },
      { provider: 'codex', strongModel: 'gpt-5.5', lightModel: 'gpt-5.5-mini' },
    );
    await engine.start({
      tasks: [task('1', 'a')],
      concurrency: 1,
      workdir: t.dir,
      resume: false,
      scenario: null,
      prd: '# The PRD\n\nBuild it.',
    });
    expect(runs[0]!.opts).toMatchObject({ provider: 'codex', model: 'gpt-5.5-mini' });
  });

  it('writes a project folder for several repos and runs each repo with its share of the agents', async () => {
    await start([task('1', 'a'), task('2', 'b'), task('3', 'b', ['2'])], {
      concurrency: 3,
    });
    const project = join(t.dir, 'project');
    expect(
      JSON.parse(readFileSync(join(project, 'project.json'), 'utf8')),
    ).toEqual({
      name: 'gx-run',
      repos: [
        { name: 'a', path: 'repos/a' },
        { name: 'b', path: 'repos/b' },
      ],
    });
    expect(lstatSync(join(project, 'repos', 'b')).isSymbolicLink()).toBe(true);
    expect(realpathSync(join(project, 'repos', 'b'))).toBe(
      realpathSync(join(t.dir, 'repos', 'acme', 'b')),
    );
    expect(readFileSync(join(project, 'contract.md'), 'utf8')).toContain(
      'Build it.',
    );
    expect(readFileSync(join(project, 'specs', 'b.md'), 'utf8')).toContain(
      '## Contract',
    );
    expect(validateTasksDir(join(project, 'tasks', 'b'))).toMatchObject({
      ok: true,
      tasks: 2,
    });
    expect(validateTasksDir(join(project, 'tasks', 'a'))).toMatchObject({
      ok: true,
      tasks: 1,
    });
    expect(runs.map((r) => [r.opts.tasksDir, r.opts.concurrency])).toEqual([
      [join(project, 'tasks', 'a'), 2],
      [join(project, 'tasks', 'b'), 1],
    ]);
    expect(runs[1]!.opts.projectDir).toBe(project);
  });

  it('rejects a plan with a dependency across repos', async () => {
    await expect(
      start([task('1', 'a'), task('2', 'b', ['1'])]),
    ).rejects.toThrow(/dependencies across repos/);
    expect(runs).toHaveLength(0);
  });

  it('fails clearly when the package has no escalation API', async () => {
    vi.mocked(loadGraphExecution).mockRejectedValueOnce(
      new EscalationUnsupportedError(),
    );
    await expect(start([task('1', 'a')])).rejects.toThrow(
      ESCALATION_UNSUPPORTED,
    );
    expect(ESCALATION_UNSUPPORTED).toBe(
      "The installed graph-execution package doesn't support escalation (KAN-106/107). Use ENGINE=fake or upgrade the engine.",
    );
  });

  it('maps the engine’s events to the adapter’s', async () => {
    const handle = await start([
      task('1', 'a'),
      task('2', 'a', ['1']),
      task('3', 'a', ['1']),
    ]);
    const run = runs[0]!;
    run.events.push({ type: 'task_state', taskId: '1', status: 'running' });
    run.events.push({ type: 'task_state', taskId: '1', status: 'validating' });
    run.events.push({ type: 'task_state', taskId: '1', status: 'merged' });
    run.events.push({ type: 'task_state', taskId: '2', status: 'failed' });
    run.events.push({
      type: 'task_state',
      taskId: 'unknown',
      status: 'running',
    });
    run.events.push({
      type: 'escalation',
      escalationId: 'E1',
      taskId: '3',
      source: 'agent',
      reason: 'The spec contradicts the code.',
      evidence: 'src/a.ts:10 says otherwise',
      questions: [
        {
          id: 'q1',
          question: 'Which one wins?',
          suggestedOptions: ['spec', 'code'],
        },
      ],
    });
    const events = await take(handle, 11);
    expect(events.slice(0, 8)).toEqual([
      { type: 'task_state', engineTaskId: '1', state: 'running' },
      {
        type: 'task_activity',
        engineTaskId: '1',
        activity: 'Coding',
        step: 'Coding',
      },
      { type: 'task_state', engineTaskId: '1', state: 'validating' },
      {
        type: 'task_activity',
        engineTaskId: '1',
        activity: 'Running the checks round 1',
        step: 'Running the checks round 1',
      },
      // The poll skipped `merging`: it's reported, since the server takes one step at a time.
      { type: 'task_state', engineTaskId: '1', state: 'merging' },
      {
        type: 'task_activity',
        engineTaskId: '1',
        activity: 'Merging',
        step: 'Merging',
      },
      { type: 'task_state', engineTaskId: '1', state: 'merged' },
      { type: 'task_activity', engineTaskId: '1', activity: null },
    ]);
    expect(events[8]).toEqual({
      type: 'task_state',
      engineTaskId: '2',
      state: 'not_done',
    });
    expect(events[10]).toEqual({
      type: 'task_state',
      engineTaskId: '3',
      state: 'escalated',
    });
    const esc = (await take(handle, 1))[0] as Extract<
      EngineEvent,
      { type: 'escalation' }
    >;
    expect(esc).toMatchObject({
      type: 'escalation',
      engineTaskId: '3',
      category: 'spec',
      evidence: [{ type: 'note', text: 'src/a.ts:10 says otherwise' }],
      engineQuestions: ['Which one wins? (spec / code)'],
    });
    expect(esc.escalationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(esc.reason).not.toContain('Which one wins?');

    await handle.resolve(esc.escalationId, {
      kind: 'continue',
      guidance: 'The spec wins.',
    });
    expect(run.applyResolution).toHaveBeenCalledWith('E1', {
      type: 'continue',
      guidance: 'The spec wins.',
    });
    await expect(
      handle.resolve(esc.escalationId, { kind: 'continue', guidance: '' }),
    ).rejects.toThrow(/Unknown escalation/);

    run.events.push({ type: 'task_state', taskId: '3', status: 'removed' });
    run.events.push({
      type: 'run_finished',
      status: 'done',
      exitCode: 0,
      integrationBranch: null,
    });
    const rest = await take(handle, 10);
    expect(rest).toContainEqual({
      type: 'task_state',
      engineTaskId: '3',
      state: 'dropped',
    });
    expect(rest.at(-1)).toEqual({ type: 'finished', notDone: ['2'] });
  });

  it('passes a failed task’s failure summary on, and ignores one for an unknown task', async () => {
    const handle = await start([task('11', 'a')]);
    const run = runs[0]!;
    run.events.push({
      type: 'task_failure',
      taskId: 'unknown',
      cause: 'nope',
      verdict: 'unclear',
    });
    run.events.push({
      type: 'task_failure',
      taskId: '11',
      cause: 'the 375 px check timed out',
      verdict: 'unclear',
    });
    run.events.push({ type: 'task_state', taskId: '11', status: 'failed' });
    const events = await take(handle, 2);
    expect(events).toEqual([
      {
        type: 'task_failure',
        engineTaskId: '11',
        cause: 'the 375 px check timed out',
        verdict: 'unclear',
      },
      { type: 'task_state', engineTaskId: '11', state: 'not_done' },
    ]);
  });

  it('passes an engine agent’s usage and a task merge on as run metrics', async () => {
    const handle = await start([task('11', 'a')]);
    const run = runs[0]!;
    const usage = {
      inputTokens: 10,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 40,
      costUsd: 0.5,
      durationMs: 1000,
      turns: 2,
      model: null,
      isError: false,
    };
    run.events.push({
      type: 'metric',
      event: { type: 'agent_usage', role: 'task', taskId: '11', usage },
    });
    run.events.push({
      type: 'metric',
      event: { type: 'agent_usage', role: 'reviewer', usage: { ...usage, model: 'm2' } },
    });
    run.events.push({
      type: 'metric',
      event: {
        type: 'merge',
        taskId: '11',
        conflicted: true,
        conflictedFiles: ['src/a.ts'],
        outcome: 'resolved',
        resolverAttempts: 1,
        detail: null,
        startedAt: new Date('2026-12-11T10:00:00Z'),
        finishedAt: new Date('2026-12-11T10:01:00Z'),
      },
    });
    const events = await take(handle, 3);
    expect(events).toEqual([
      {
        type: 'metric',
        event: {
          type: 'agent_usage',
          key: expect.stringMatching(/^engine:/),
          role: 'task',
          source: 'engine',
          provider: 'claude',
          // The engine's own model when the CLI didn't name one.
          model: 'claude-sonnet-5-5',
          engineTaskId: '11',
          runRepoId: 'repo-a',
          inputTokens: 10,
          outputTokens: 20,
          cacheReadTokens: 30,
          cacheWriteTokens: 40,
          costUsd: 0.5,
          durationMs: 1000,
          turns: 2,
          ok: true,
        },
      },
      {
        type: 'metric',
        event: expect.objectContaining({ role: 'reviewer', model: 'm2', runRepoId: 'repo-a' }),
      },
      {
        type: 'metric',
        event: {
          type: 'merge_recorded',
          key: `engine:${run.opts.runId}:11`,
          kind: 'task_into_integration',
          runRepoId: 'repo-a',
          engineTaskId: '11',
          sourceRef: null,
          targetRef: null,
          conflicted: true,
          conflictedFiles: ['src/a.ts'],
          outcome: 'resolved',
          resolverAttempts: 1,
          detail: null,
          startedAt: '2026-12-11T10:00:00.000Z',
          finishedAt: '2026-12-11T10:01:00.000Z',
        },
      },
    ]);
    expect((events[1] as { event: object }).event).not.toHaveProperty('engineTaskId');
  });

  it('turns a drop into removing the task and its dependents, and plan changes into task edits', async () => {
    const handle = await start([
      task('1', 'a'),
      task('2', 'a', ['1']),
      task('3', 'a', ['2']),
      task('4', 'a'),
    ]);
    const run = runs[0]!;
    const esc = async (id: string, taskId: string) => {
      run.events.push({
        type: 'escalation',
        escalationId: id,
        taskId,
        source: 'validation',
        reason: 'Tests fail.',
        evidence: '',
        questions: [],
      });
      const evs = await take(handle, 2);
      return evs.find(
        (e): e is Extract<EngineEvent, { type: 'escalation' }> =>
          e.type === 'escalation',
      )!;
    };
    const e1 = await esc('E1', '2');
    expect(e1.category).toBe('code');
    await handle.resolve(e1.escalationId, {
      kind: 'drop',
      engineTaskIds: ['2'],
    });
    expect(run.applyResolution).toHaveBeenLastCalledWith(
      'E1',
      expect.objectContaining({ type: 'change', removeTaskIds: ['2', '3'] }),
    );

    const e2 = await esc('E2', '4');
    await handle.resolve(e2.escalationId, {
      kind: 'change',
      planChanges: [
        { op: 'edit', task: { engineTaskId: '4', spec: 'Do it differently.' } },
        {
          op: 'add',
          task: {
            engineTaskId: '5',
            title: 'New',
            spec: 'More.',
            dependsOn: ['4'],
          },
        },
      ],
    });
    expect(run.applyResolution).toHaveBeenLastCalledWith('E2', {
      type: 'change',
      editTasks: [{ id: '4', content: '# Task 4\n\nDo it differently.\n' }],
      addTasks: [{ id: '5', content: '# New\n\nMore.\n', dependencies: ['4'] }],
    });
  });

  describe('review step escalations (graph-execution 2.0.8)', () => {
    type Esc = Extract<EngineEvent, { type: 'escalation' }>;
    const review = (
      id: string,
      node: '@tester' | '@review',
      extra: Partial<Extract<GeEvent, { type: 'escalation' }>> = {},
    ): GeEvent => ({
      type: 'escalation',
      escalationId: id,
      taskId: node,
      source: node === '@review' ? 'review' : 'tester',
      reason: 'r',
      evidence: '',
      questions: [],
      ...extra,
    });
    const next = async (handle: EngineHandle) =>
      (await take(handle, 1))[0] as Esc;

    it('takes the @review count from the engine’s record, so a resumed run’s open second @review stays the second', async () => {
      // A resumed engine run gets a new RepoRun: our own count starts again, the record's does not.
      const handle = await start([task('1', 'a')]);
      const [a] = runs as [FakeRun];
      a.events.push(review('E2', '@review', { autoEscalation: 2 }));
      expect((await next(handle)).reviewEscalation).toBe(2);
      // The review started over (the engine reset its count): the next one is a first again.
      a.events.push(review('E3', '@review', { autoEscalation: 1 }));
      expect((await next(handle)).reviewEscalation).toBe(1);
    });

    it('counts each run’s @review escalations, passes source, findings and cases, and sets the category', async () => {
      const handle = await start([task('1', 'a'), task('2', 'b')]);
      const [a, b] = runs as [FakeRun, FakeRun];
      a.events.push(
        review('E1', '@review', { findings: ['plan-T1'], cases: ['T1'] }),
      );
      const e1 = await next(handle);
      expect(e1).toMatchObject({
        engineTaskId: '@review',
        category: 'code',
        source: 'review',
        findings: ['plan-T1'],
        cases: ['T1'],
        reviewEscalation: 1,
      });
      a.events.push(review('E2', '@tester', { findings: ['plan-T2'] }));
      const e2 = await next(handle);
      expect(e2).toMatchObject({
        engineTaskId: '@tester',
        category: 'spec',
        source: 'tester',
        findings: ['plan-T2'],
        cases: [],
      });
      expect(e2).not.toHaveProperty('reviewEscalation');
      a.events.push(review('E3', '@review'));
      expect(await next(handle)).toMatchObject({
        reviewEscalation: 2,
        findings: [],
        cases: [],
      });
      a.events.push(review('E4', '@review'));
      expect((await next(handle)).reviewEscalation).toBe(2);
      // The other repo's engine run counts on its own.
      b.events.push(review('E1', '@review'));
      expect((await next(handle)).reviewEscalation).toBe(1);

      a.events.push({
        type: 'escalation',
        escalationId: 'E5',
        taskId: '1',
        source: 'agent',
        reason: 'r',
        evidence: '',
        questions: [],
      });
      const agent = (await take(handle, 2))[1] as Esc;
      expect(agent).toMatchObject({ category: 'spec', source: 'agent' });
      expect(agent).not.toHaveProperty('reviewEscalation');
      a.events.push({
        type: 'escalation',
        escalationId: 'E6',
        taskId: '1',
        source: 'validation',
        reason: 'r',
        evidence: '',
        questions: [],
      });
      expect(await next(handle)).toMatchObject({
        category: 'code',
        source: 'validation',
      });
    });

    it('passes stop as abort and continue with its waive', async () => {
      const handle = await start([task('1', 'a')]);
      const run = runs[0]!;
      run.events.push(review('E1', '@tester', { findings: ['plan-T1'] }));
      const e1 = await next(handle);
      await handle.resolve(e1.escalationId, {
        kind: 'continue',
        guidance: 'The case is wrong.',
        waive: ['plan-T1'],
      });
      expect(run.applyResolution).toHaveBeenLastCalledWith('E1', {
        type: 'continue',
        guidance: 'The case is wrong.',
        waive: ['plan-T1'],
      });
      run.events.push(review('E2', '@tester'));
      const e2 = await next(handle);
      await handle.resolve(e2.escalationId, {
        kind: 'continue',
        guidance: 'Go on.',
        waive: [],
      });
      expect(run.applyResolution).toHaveBeenLastCalledWith('E2', {
        type: 'continue',
        guidance: 'Go on.',
      });
      run.events.push(review('E3', '@review'));
      const e3 = await next(handle);
      await handle.resolve(e3.escalationId, { kind: 'stop' });
      expect(run.applyResolution).toHaveBeenLastCalledWith('E3', {
        type: 'abort',
      });
    });

    it('rejects a refused resolution with the engine’s message, logs it, and keeps the escalation and the run', async () => {
      const write = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      try {
        const handle = await start([task('1', 'a')]);
        const run = runs[0]!;
        run.events.push(review('E2', '@review'));
        const esc = await next(handle);
        run.applyResolution.mockRejectedValueOnce(
          new Error(
            'graph-execution refused the resolution of E2 (exit 1): fix_budget_spent',
          ),
        );
        await expect(
          handle.resolve(esc.escalationId, {
            kind: 'continue',
            guidance: 'One more pass.',
          }),
        ).rejects.toThrow(/fix_budget_spent/);
        expect(
          write.mock.calls
            .map((c) => String(c[0]))
            .some((l) => l.includes('fix_budget_spent')),
        ).toBe(true);
        await handle.resolve(esc.escalationId, {
          kind: 'continue',
          guidance: 'Waive it.',
          waive: ['plan-T1'],
        });
        expect(run.applyResolution).toHaveBeenLastCalledWith('E2', {
          type: 'continue',
          guidance: 'Waive it.',
          waive: ['plan-T1'],
        });
        // The run goes on to its end.
        run.events.push({ type: 'task_state', taskId: '1', status: 'merged' });
        run.events.push({
          type: 'run_finished',
          status: 'done',
          exitCode: 0,
          integrationBranch: null,
        });
        const rest = await take(handle, 10);
        expect(rest.at(-1)).toEqual({ type: 'finished', notDone: [] });
      } finally {
        write.mockRestore();
      }
    });
  });

  it('passes a hard stop to the engine', async () => {
    const handle = await start([task('1', 'a'), task('2', 'b')]);
    await handle.hardStop();
    expect(runs.map((r) => r.abort.mock.calls.length)).toEqual([1, 1]);
    expect(handle.snapshotDir()).toBe(t.dir);
  });

  describe('after a restore (a recovery or a continuation)', () => {
    const repo = () => join(t.dir, 'repos', 'acme', 'a');
    const sh = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args],
        { cwd: repo(), encoding: 'utf8' },
      ).trim();

    /**
     * A first engine run of tasks 1 and 2 (2 depends on 1) that was cut off after task 1 merged:
     * task 1's merge is only on the engine's branch, the run's branch is still at the base.
     */
    async function cutOffRun(status = 'running') {
      sh('init', '-q', '-b', 'gx/run');
      sh('commit', '-q', '--allow-empty', '-m', 'base');
      await start([task('1', 'a'), task('2', 'a', ['1'])]);
      const first = runs[0]!.opts;
      const branch = `graph/${first.runId}`;
      sh('checkout', '-q', '-b', branch);
      writeFileSync(join(repo(), 'one.txt'), '1\n');
      sh('add', 'one.txt');
      sh('commit', '-q', '-m', 'Merge task 1');
      const mergeCommit = sh('rev-parse', 'HEAD');
      sh('checkout', '-q', 'gx/run');
      const runDir = join(repo(), '.graph-execution', first.runId);
      mkdirSync(runDir, { recursive: true });
      writeFileSync(
        join(runDir, 'state.json'),
        JSON.stringify({
          status,
          integrationBranch: branch,
          tasksSource: 'folder',
          tasksDir: join(repo(), '.agents', 'tasks'),
          tasks: {
            '1': { status: 'merged', mergeCommit },
            '2':
              status === 'done'
                ? { status: 'merged', mergeCommit }
                : { status: 'running' },
          },
        }),
      );
      return { first, branch, mergeCommit };
    }

    it('resumes the engine run when its tasks are ours, without rewriting its task files', async () => {
      const { first } = await cutOffRun();
      // Rewriting the folder would change its hash, and the engine would refuse to resume.
      const marker = join(repo(), '.agents', 'tasks', 'untouched');
      writeFileSync(marker, '');
      await start([task('1', 'a'), task('2', 'a', ['1'])], {
        resume: true,
        doneTasks: ['1'],
      });
      expect(runs[1]!.opts).toMatchObject({
        resume: true,
        runId: first.runId,
      });
      expect(existsSync(marker)).toBe(true);
    });

    it('keeps the merged work and runs only the rest when the tasks changed', async () => {
      const { first, mergeCommit } = await cutOffRun();
      const changed = { ...task('2', 'a', ['1']), spec: 'Do part 2.\n\nX.' };
      await start([task('1', 'a'), changed], {
        resume: true,
        doneTasks: ['1'],
      });
      expect(runs[1]!.opts.resume).toBe(false);
      expect(runs[1]!.opts.runId).not.toBe(first.runId);
      // Task 1's merge is on the run's branch now; only task 2 runs, without its dependency.
      expect(sh('rev-parse', 'HEAD')).toBe(mergeCommit);
      const dir = join(repo(), '.agents', 'tasks');
      expect(readdirSync(dir)).toEqual(['2.json']);
      expect(
        JSON.parse(readFileSync(join(dir, '2.json'), 'utf8')),
      ).toMatchObject({ id: '2', dependencies: [] });
    });

    it('runs nothing when a finished engine run merged every task', async () => {
      await cutOffRun('done');
      const handle = await start([task('1', 'a'), task('2', 'a', ['1'])], {
        resume: true,
        doneTasks: ['1', '2'],
      });
      expect(runs).toHaveLength(1);
      expect(await take(handle, 1)).toEqual([
        { type: 'finished', notDone: [] },
      ]);
    });
  });
});

describe('validateTasksDir', () => {
  it('reports what the to-tasks validator reports', async () => {
    const { writeFileSync, mkdirSync } = await import('node:fs');
    const dir = join(t.dir, 'bad');
    mkdirSync(dir);
    writeFileSync(
      join(dir, '1.json'),
      JSON.stringify({ id: '1', content: 'x', dependencies: ['2'] }),
    );
    writeFileSync(
      join(dir, '2.json'),
      JSON.stringify({ id: '2', content: 'y', dependencies: ['1', '9'] }),
    );
    const r = validateTasksDir(dir);
    expect(r.ok).toBe(false);
    expect(r.problems).toContain(
      '2.json: task "2" depends on unknown task "9"',
    );
    expect(
      r.problems.some((p) => p.includes('dependency cycle: 1 -> 2 -> 1')),
    ).toBe(true);
    writeFileSync(
      join(dir, '3.json'),
      JSON.stringify({ id: '', content: 'z' }),
    );
    expect(validateTasksDir(dir).problems).toEqual([
      '3.json: invalid task: "id" must be a non-empty string',
    ]);
    expect(validateTasksDir(join(t.dir, 'missing')).ok).toBe(false);
  });
});

describe('statesBetween', () => {
  it('fills in the steps a poll skipped on the way to merged', () => {
    expect(statesBetween('running', 'merged')).toEqual([
      'validating',
      'merging',
      'merged',
    ]);
    expect(statesBetween('not_started', 'merged')).toEqual([
      'running',
      'validating',
      'merging',
      'merged',
    ]);
    expect(statesBetween('validating', 'merged')).toEqual([
      'merging',
      'merged',
    ]);
  });

  it('passes every other change through as it is', () => {
    expect(statesBetween('not_started', 'running')).toEqual(['running']);
    expect(statesBetween('merging', 'merged')).toEqual(['merged']);
    expect(statesBetween('validating', 'running')).toEqual(['running']);
    expect(statesBetween('running', 'not_done')).toEqual(['not_done']);
    expect(statesBetween('running', 'escalated')).toEqual(['escalated']);
  });
});

describe('idle: nothing can move without the user', () => {
  const escalate = (run: FakeRun, id: string, taskId: string) =>
    run.events.push({
      type: 'escalation',
      escalationId: id,
      taskId,
      source: 'agent',
      reason: 'Needs a decision.',
      evidence: '',
      questions: [],
    });

  it('sends idle once every open task is escalated or waits on one, and again after the next escalation', async () => {
    const handle = await start([task('1', 'a'), task('2', 'a', ['1']), task('3', 'a', ['2'])]);
    const run = runs[0]!;
    run.events.push({ type: 'task_state', taskId: '1', status: 'running' });
    escalate(run, 'E1', '1');
    // running + its step, escalated, escalation, then idle: 2 and 3 wait on 1.
    const events = await take(handle, 5);
    expect(events.at(-1)).toEqual({ type: 'idle' });
    expect(events.filter((e) => e.type === 'idle')).toHaveLength(1);
    const esc = events.find(
      (e): e is Extract<EngineEvent, { type: 'escalation' }> => e.type === 'escalation',
    )!;
    await handle.resolve(esc.escalationId, { kind: 'continue', guidance: 'Go on.' });
    run.events.push({ type: 'task_state', taskId: '1', status: 'running' });
    escalate(run, 'E2', '1');
    const again = await take(handle, 5);
    expect(again.at(-1)).toEqual({ type: 'idle' });
  });

  it('sends no idle while a task can still start', async () => {
    const handle = await start([task('1', 'a'), task('2', 'a')]);
    const run = runs[0]!;
    escalate(run, 'E1', '1');
    run.events.push({ type: 'task_state', taskId: '2', status: 'running' });
    run.events.push({ type: 'task_state', taskId: '2', status: 'validating' });
    const events = await take(handle, 6);
    expect(events.map((e) => e.type)).not.toContain('idle');
  });

  it('waits for every repo’s run to be blocked', async () => {
    const handle = await start([task('1', 'a'), task('2', 'b')]);
    const [ra, rb] = [runs.find((r) => r.opts.workDir.endsWith('/a'))!, runs.find((r) => r.opts.workDir.endsWith('/b'))!];
    escalate(ra, 'E1', '1');
    const first = await take(handle, 2);
    expect(first.map((e) => e.type)).not.toContain('idle');
    escalate(rb, 'E2', '2');
    const second = await take(handle, 3);
    expect(second.at(-1)).toEqual({ type: 'idle' });
  });

  it('passes an edit’s dependencies to the engine', async () => {
    const handle = await start([task('1', 'a'), task('2', 'a'), task('3', 'a')]);
    const run = runs[0]!;
    escalate(run, 'E1', '3');
    const events = await take(handle, 2);
    const esc = events.find(
      (e): e is Extract<EngineEvent, { type: 'escalation' }> => e.type === 'escalation',
    )!;
    await handle.resolve(esc.escalationId, {
      kind: 'change',
      planChanges: [{ op: 'edit', task: { engineTaskId: '3', dependsOn: ['1', '2'] } }],
    });
    expect(run.applyResolution).toHaveBeenLastCalledWith('E1', {
      type: 'change',
      editTasks: [{ id: '3', dependencies: ['1', '2'] }],
    });
  });
});
