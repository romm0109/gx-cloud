import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { SetupSpec } from '@graph-execution-cloud/contracts';
import { tempDir } from '../test/helpers.js';
import {
  buildEngineConfig,
  engineConfigPath,
  setupLockCommand,
  reviewersPath,
  engineConfigText,
  failureLineReader,
  parseFailureLine,
  sameGraph,
  startCliRun,
  toEngineResolution,
  type GeEvent,
  type GeRun,
  type GeRunOptions,
  type RepoSetup,
} from './graph-execution-api.js';

let t: ReturnType<typeof tempDir>;
let cli: string;

beforeEach(() => {
  t = tempDir();
  // A stand-in CLI: records its arguments next to itself and exits.
  cli = join(t.dir, 'fake-cli.cjs');
  writeFileSync(
    cli,
    `require('node:fs').writeFileSync(__filename + '.args.json', JSON.stringify(process.argv.slice(2)));\n`,
  );
  for (const r of ['api', 'web'])
    mkdirSync(join(t.dir, 'repos', 'acme', r), { recursive: true });
});
afterEach(() => t.cleanup());

const setup = (baseline: string[] = []): RepoSetup => ({
  spec: SetupSpec.parse({
    install: ['pnpm i'],
    build: ['pnpm build'],
    lint: ['pnpm lint'],
    test: ['pnpm test'],
  }),
  baselineFailures: baseline.map((name) => ({ name, secrets: [] })),
});

function opts(repo: string, extra: Partial<GeRunOptions> = {}): GeRunOptions {
  return {
    workDir: join(t.dir, 'repos', 'acme', repo),
    tasksDir: join(t.dir, 'tasks'),
    specPath: join(t.dir, 'prd.md'),
    provider: 'claude',
    concurrency: 2,
    resume: false,
    merge: false,
    escalation: true,
    runId: 'gx-run-1',
    setup: setup(),
    ...extra,
  };
}

async function finished(run: GeRun): Promise<GeEvent[]> {
  const out: GeEvent[] = [];
  for await (const e of run.events) out.push(e);
  return out;
}

const argsOfLastRun = (): string[] =>
  JSON.parse(readFileSync(`${cli}.args.json`, 'utf8')) as string[];

describe('buildEngineConfig', () => {
  it('validates with build, lint and test, in that order', () => {
    expect(buildEngineConfig(setup())).toEqual({
      setup: [setupLockCommand('pnpm i')],
      validate: ['pnpm build', 'pnpm lint', 'pnpm test'],
      validateAt: 'task',
    });
  });

  it('keeps install, build, lint, test in order whatever order the spec lists its stages', () => {
    const spec = SetupSpec.parse({
      test: ['t1', 't2'],
      lint: ['l1'],
      build: ['b1', 'b2'],
      install: ['i1'],
    });
    expect(buildEngineConfig({ spec, baselineFailures: [] })).toEqual({
      setup: [setupLockCommand('i1')],
      validate: ['b1', 'b2', 'l1', 't1', 't2'],
      validateAt: 'task',
    });
  });

  it('runs lint and test through the baseline gate when tests already failed, build stays plain', () => {
    const { validate } = buildEngineConfig(setup(['auth.spec']));
    expect(validate[0]).toBe('pnpm build');
    const names = Buffer.from(JSON.stringify(['auth.spec'])).toString('base64');
    for (const [i, command] of [
      [1, 'pnpm lint'],
      [2, 'pnpm test'],
    ] as const) {
      expect(validate[i]).toContain(`GX_BASELINE_FAILURES=${names}`);
      expect(validate[i]).toContain('baseline-gate');
      expect(validate[i]).toMatch(new RegExp(`-- '${command}'$`));
    }
  });

  it('has no commands without a setup', () => {
    expect(buildEngineConfig(null)).toEqual({
      setup: [],
      validate: [],
      validateAt: 'task',
    });
  });

  it('is deterministic, keys in a fixed order', () => {
    expect(engineConfigText(setup())).toBe(
      engineConfigText(setup()),
    );
    expect(Object.keys(buildEngineConfig(setup()))).toEqual([
      'setup',
      'validate',
      'validateAt',
    ]);
    expect(engineConfigText(setup())).toBe(
      `{\n  "setup": [\n    ${JSON.stringify(setupLockCommand('pnpm i'))}\n  ],\n  "validate": [\n    "pnpm build",\n    "pnpm lint",\n    "pnpm test"\n  ],\n  "validateAt": "task"\n}\n`,
    );
  });
});

describe('setupLockCommand', () => {
  const hasFlock = spawnSync('sh', ['-c', 'command -v flock']).status === 0;
  const run = (command: string, cwd: string) =>
    spawnSync('sh', ['-c', command], { cwd, encoding: 'utf8' });

  it('runs the command in the current folder and keeps its exit code and quotes', () => {
    const lock = join(t.dir, 'setup.lock');
    const r = run(setupLockCommand(`echo "it's here" > out.txt; exit 3`, lock), t.dir);
    expect(r.status).toBe(3);
    expect(readFileSync(join(t.dir, 'out.txt'), 'utf8')).toBe("it's here\n");
  });

  it.skipIf(!hasFlock)(
    'holds the lock while the command runs, and not after, even with a background process left',
    async () => {
      const lock = join(t.dir, 'setup.lock');
      const free = () => run(`flock -n '${lock}' true`, t.dir).status === 0;
      const child = spawn(
        'sh',
        [
          '-c',
          setupLockCommand(
            '(while [ ! -f stop ]; do sleep 0.02; done) & touch started; while [ ! -f go ]; do sleep 0.02; done',
            lock,
          ),
        ],
        { cwd: t.dir, stdio: 'ignore' },
      );
      const exited = new Promise<number | null>((r) => child.once('exit', r));
      await vi.waitFor(() => expect(existsSync(join(t.dir, 'started'))).toBe(true));
      expect(free()).toBe(false);
      writeFileSync(join(t.dir, 'go'), '');
      expect(await exited).toBe(0);
      // The background loop still runs, but it doesn't hold the lock (`flock -o`).
      expect(free()).toBe(true);
      writeFileSync(join(t.dir, 'stop'), '');
    },
  );
});

describe('engineConfigPath', () => {
  it('is next to the clone, outside it, and differs per repo of the same owner', () => {
    const api = join(t.dir, 'repos', 'acme', 'api');
    const web = join(t.dir, 'repos', 'acme', 'web');
    expect(engineConfigPath(api)).toBe(
      join(t.dir, 'repos', 'acme', 'api.gx-engine.config.json'),
    );
    expect(relative(api, engineConfigPath(api)).startsWith('..')).toBe(true);
    expect(engineConfigPath(api)).not.toBe(engineConfigPath(web));
  });
});

describe('startCliRun', () => {
  it('passes the provider and the model', async () => {
    await finished(
      await startCliRun(cli, opts('api', { model: 'claude-haiku-5-5' })),
    );
    const args = argsOfLastRun();
    expect(args[args.indexOf('--provider') + 1]).toBe('claude');
    expect(args[args.indexOf('--model') + 1]).toBe('claude-haiku-5-5');
  });

  it('passes provider codex and the light model, and the Codex env from the runner', async () => {
    cli = join(t.dir, 'codex-cli.cjs');
    writeFileSync(
      cli,
      `require('node:fs').writeFileSync(__filename + '.json', JSON.stringify({ args: process.argv.slice(2), base: process.env.OPENAI_BASE_URL, key: process.env.OPENAI_API_KEY }));\n`,
    );
    process.env.OPENAI_BASE_URL = 'https://egress.test/openai';
    process.env.OPENAI_API_KEY = 'gxr_run_token';
    try {
      await finished(
        await startCliRun(cli, opts('api', { provider: 'codex', model: 'gpt-5.5-mini' })),
      );
    } finally {
      delete process.env.OPENAI_BASE_URL;
      delete process.env.OPENAI_API_KEY;
    }
    const seen = JSON.parse(readFileSync(`${cli}.json`, 'utf8')) as {
      args: string[];
      base: string;
      key: string;
    };
    expect(seen.args[seen.args.indexOf('--provider') + 1]).toBe('codex');
    expect(seen.args[seen.args.indexOf('--model') + 1]).toBe('gpt-5.5-mini');
    expect(seen.base).toBe('https://egress.test/openai');
    expect(seen.key).toBe('gxr_run_token');
  });

  it('writes the config outside the clone and passes --config', async () => {
    const o = opts('api');
    await finished(await startCliRun(cli, o));
    const path = engineConfigPath(o.workDir);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      setup: [setupLockCommand('pnpm i')],
      validate: ['pnpm build', 'pnpm lint', 'pnpm test'],
      validateAt: 'task',
    });
    const args = argsOfLastRun();
    expect(args[args.indexOf('--config') + 1]).toBe(path);
    expect(args).not.toContain('--resume');
  });

  it('writes empty lists without a setup', async () => {
    const o = opts('web', { setup: null });
    await finished(await startCliRun(cli, o));
    expect(
      JSON.parse(readFileSync(engineConfigPath(o.workDir), 'utf8')),
    ).toEqual({ setup: [], validate: [], validateAt: 'task' });
  });

  it('keeps the config as it is on --resume and passes no --config (the engine refuses one)', async () => {
    const o = opts('api');
    await finished(await startCliRun(cli, o));
    const path = engineConfigPath(o.workDir);
    const before = readFileSync(path, 'utf8');
    const past = new Date(Date.now() - 60_000);
    utimesSync(path, past, past);
    const mtime = statSync(path).mtimeMs;

    // A different setup by now: the saved file still wins (the engine checks its hash).
    await finished(
      await startCliRun(cli, { ...o, resume: true, setup: setup(['auth.spec']) }),
    );
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(statSync(path).mtimeMs).toBe(mtime);
    const args = argsOfLastRun();
    expect(args).toEqual(['--resume', '--run', 'gx-run-1', '--no-merge']);
  });

  describe('reviewers', () => {
    const reviewers = { reviewers: [{ id: 'security', name: 'Security', blockAt: 'never' }] };

    it('writes the reviewers file next to the config and passes --reviewers', async () => {
      const o = opts('api', { reviewers });
      await finished(await startCliRun(cli, o));
      const path = join(t.dir, 'repos', 'acme', 'api.gx-reviewers.json');
      expect(reviewersPath(o.workDir)).toBe(path);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(reviewers);
      const args = argsOfLastRun();
      expect(args[args.indexOf('--reviewers') + 1]).toBe(path);
    });

    it('passes no flag and writes no file without reviewers', async () => {
      const o = opts('api', { reviewers: null });
      await finished(await startCliRun(cli, o));
      expect(argsOfLastRun()).not.toContain('--reviewers');
      expect(existsSync(reviewersPath(o.workDir))).toBe(false);
    });

    it('passes no flag on --resume and keeps the file', async () => {
      const o = opts('api', { reviewers });
      await finished(await startCliRun(cli, o));
      const path = reviewersPath(o.workDir);
      const past = new Date(Date.now() - 60_000);
      utimesSync(path, past, past);
      const mtime = statSync(path).mtimeMs;
      await finished(await startCliRun(cli, { ...o, resume: true, reviewers: { reviewers: [] } }));
      expect(argsOfLastRun()).toEqual(['--resume', '--run', 'gx-run-1', '--no-merge']);
      expect(statSync(path).mtimeMs).toBe(mtime);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(reviewers);
    });
  });

  it('runs the engine with the repo’s check environment', async () => {
    cli = join(t.dir, 'env-cli.cjs');
    writeFileSync(
      cli,
      `require('node:fs').writeFileSync(__filename + '.env.json', JSON.stringify({ NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL, CI: process.env.CI }));\n`,
    );
    const env = { NODE_ENV: 'test', DATABASE_URL: 'postgres://x', CI: 'true' };
    await finished(
      await startCliRun(cli, opts('api', { setup: { ...setup(), env } })),
    );
    expect(JSON.parse(readFileSync(`${cli}.env.json`, 'utf8'))).toEqual(env);
  });
});

describe('sameGraph', () => {
  const g = (over: Record<string, unknown> = {}) => ({
    nodes: [
      { id: '1', title: 'One', status: 'running', startedAt: 10_000, ...over },
      { id: '@gate', title: 'validate', status: 'pending' },
    ],
    edges: [{ from: '1', to: '@gate' }],
  });

  it('is true for an identical graph', () => {
    expect(sameGraph(g(), g())).toBe(true);
  });

  it('ignores startedAt/endedAt changes under a second', () => {
    expect(sameGraph(g(), g({ startedAt: 10_999 }))).toBe(true);
    expect(sameGraph(g({ endedAt: 20_000 }), g({ endedAt: 19_500 }))).toBe(
      true,
    );
  });

  it('sees a timestamp change of a second or more, or a new one', () => {
    expect(sameGraph(g(), g({ startedAt: 11_000 }))).toBe(false);
    expect(sameGraph(g(), g({ endedAt: 10_100 }))).toBe(false);
  });

  it('sees other changes, however small', () => {
    expect(sameGraph(g(), g({ status: 'done' }))).toBe(false);
    expect(sameGraph(g(), g({ attempt: 2 }))).toBe(false);
    expect(sameGraph(g(), { ...g(), edges: [] })).toBe(false);
    expect(sameGraph(g({ detail: 'a' }), g({ detail: 'b' }))).toBe(false);
  });

  it('applies the slack only to the timestamp keys', () => {
    expect(sameGraph(g({ attempt: 1 }), g({ attempt: 1.5 }))).toBe(false);
  });
});

describe('startCliRun graph polling', () => {
  // A CLI that stays alive a while, so the run is polled a few times.
  const slowCli = () => {
    const path = join(t.dir, 'slow-cli.cjs');
    writeFileSync(path, `setTimeout(() => {}, 400);\n`);
    return path;
  };
  const graph = (status: string, startedAt = 1_000) => ({
    nodes: [{ id: '1', title: 'One', status, startedAt }],
    edges: [],
  });
  const graphs = (events: GeEvent[]) =>
    events
      .filter((e) => e.type === 'engine_graph')
      .map((e) => (e as { graph: unknown }).graph);

  it('pushes a changed graph, not an identical or sub-second one, and once more on finish', async () => {
    const reads = [
      graph('running'),
      graph('running'),
      graph('running', 1_500),
      graph('done', 1_500),
    ];
    let i = 0;
    const readRunGraph = vi.fn(async (dir: string) => {
      expect(dir).toBe(
        join(t.dir, 'repos', 'acme', 'api', '.graph-execution', 'gx-run-1'),
      );
      return reads[Math.min(i++, reads.length - 1)]!;
    });
    const events = await finished(
      await startCliRun(slowCli(), {
        ...opts('api'),
        pollMs: 50,
        readRunGraph,
      }),
    );
    expect(readRunGraph.mock.calls.length).toBeGreaterThan(reads.length);
    // running (first), done (changed), then done again on finish.
    expect(graphs(events)).toEqual([
      graph('running'),
      graph('done', 1_500),
      graph('done', 1_500),
    ]);
    expect(events.at(-1)?.type).toBe('run_finished');
    expect(events.at(-2)?.type).toBe('engine_graph');
  });

  it('logs a failing read once, never fails the run, and keeps polling the tasks', async () => {
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const o = { ...opts('api'), pollMs: 50 };
    const runDir = join(o.workDir, '.graph-execution', 'gx-run-1');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, 'state.json'),
      JSON.stringify({ status: 'done', tasks: { '1': { status: 'merged' } } }),
    );
    const readRunGraph = vi.fn(async () => {
      throw new Error('graph.json is broken');
    });
    try {
      const events = await finished(
        await startCliRun(slowCli(), { ...o, readRunGraph }),
      );
      expect(readRunGraph.mock.calls.length).toBeGreaterThan(1);
      expect(graphs(events)).toEqual([]);
      expect(events).toContainEqual({
        type: 'task_state',
        taskId: '1',
        status: 'merged',
      });
      expect(events.at(-1)).toMatchObject({
        type: 'run_finished',
        status: 'done',
        exitCode: 0,
      });
      const lines = write.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.includes('graph'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('graph.json is broken');
    } finally {
      write.mockRestore();
    }
  });
});

describe('parseFailureLine', () => {
  it('reads the task, the cause and the verdict', () => {
    expect(
      parseFailureLine(
        'task 11 failed: the 375 px check timed out (retry: unclear)',
      ),
    ).toEqual({
      type: 'task_failure',
      taskId: '11',
      cause: 'the 375 px check timed out',
      verdict: 'unclear',
    });
  });

  it('ignores ANSI colors and a trailing carriage return', () => {
    expect(
      parseFailureLine(
        '\x1b[31mtask t-2 failed:\x1b[0m tests kept failing (retry: \x1b[1mlikely_to_work\x1b[0m)\r',
      ),
    ).toMatchObject({
      taskId: 't-2',
      cause: 'tests kept failing',
      verdict: 'likely_to_work',
    });
  });

  it('ignores a line that is not a failure summary', () => {
    expect(parseFailureLine('task 3 merged')).toBeNull();
    expect(parseFailureLine('task 3 failed: no verdict')).toBeNull();
    expect(
      parseFailureLine('task 3 failed: x (retry: maybe)'),
    ).toBeNull();
    expect(
      parseFailureLine('  task 3 failed: x (retry: unclear)'),
    ).toBeNull();
  });
});

describe('failureLineReader', () => {
  it('joins a line split across two chunks and passes each summary once', () => {
    const got: unknown[] = [];
    const r = failureLineReader((e) => got.push(e));
    r.push('starting\ntask 4 failed: the bu');
    expect(got).toEqual([]);
    r.push('ild broke (retry: unlikely_to_help)\nother line\n');
    r.push('task 4 failed: the build broke (retry: unlikely_to_help)\n');
    r.push('task 4 failed: lint failed (retry: unclear)');
    r.end();
    expect(got).toEqual([
      {
        type: 'task_failure',
        taskId: '4',
        cause: 'the build broke',
        verdict: 'unlikely_to_help',
      },
      {
        type: 'task_failure',
        taskId: '4',
        cause: 'lint failed',
        verdict: 'unclear',
      },
    ]);
  });
});

describe('startCliRun failure summaries', () => {
  it('pushes a task_failure for a summary line the CLI prints', async () => {
    const path = join(t.dir, 'failing-cli.cjs');
    writeFileSync(
      path,
      `process.stdout.write('task 11 failed: the 375 px ');\n` +
        `setTimeout(() => process.stdout.write('check timed out (retry: unclear)\\nbye\\n'), 30);\n`,
    );
    const events = await finished(await startCliRun(path, opts('api')));
    expect(events.filter((e) => e.type === 'task_failure')).toEqual([
      {
        type: 'task_failure',
        taskId: '11',
        cause: 'the 375 px check timed out',
        verdict: 'unclear',
      },
    ]);
    expect(events.at(-1)?.type).toBe('run_finished');
  });
});

describe('startCliRun escalations', () => {
  it('passes a review escalation’s source, findings and cases on', async () => {
    const o = opts('api');
    const dir = join(o.workDir, '.graph-execution', 'gx-run-1', 'escalations');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'E1.json'),
      JSON.stringify({
        id: 'E1',
        node: '@tester',
        source: 'tester',
        status: 'open',
        reason: 'T1 contradicts the spec',
        evidence: 'spec §2',
        findings: ['plan-T1'],
        cases: ['T1'],
      }),
    );
    writeFileSync(
      join(dir, 'E2.json'),
      JSON.stringify({
        id: 'E2',
        node: '@review',
        source: 'review',
        status: 'open',
        reason: 'out of fix passes',
        evidence: '',
        findings: 'plan-T2',
        cases: [2],
        autoEscalation: 2,
      }),
    );
    const events = await finished(await startCliRun(cli, o));
    const escalations = events.filter((e) => e.type === 'escalation');
    expect(escalations).toEqual([
      {
        type: 'escalation',
        escalationId: 'E1',
        taskId: '@tester',
        source: 'tester',
        findings: ['plan-T1'],
        cases: ['T1'],
        reason: 'T1 contradicts the spec',
        evidence: 'spec §2',
        questions: [],
      },
      {
        type: 'escalation',
        escalationId: 'E2',
        taskId: '@review',
        source: 'review',
        autoEscalation: 2,
        reason: 'out of fix passes',
        evidence: '',
        questions: [],
      },
    ]);
  });

  it('rejects a refused resolution with the engine’s message', async () => {
    const path = join(t.dir, 'refusing-cli.cjs');
    writeFileSync(
      path,
      `if (process.argv[2] === 'resolve') { process.stderr.write('fix_budget_spent: continue needs waive\\n'); process.exit(1); }\n`,
    );
    const run = await startCliRun(path, opts('api'));
    await finished(run);
    await expect(
      run.applyResolution('E3', { type: 'continue', guidance: 'go on' }),
    ).rejects.toThrow(
      /graph-execution refused the resolution of E3 \(exit 1\): fix_budget_spent: continue needs waive/,
    );
  });
});

describe('toEngineResolution', () => {
  it('holds waive on continue only when there is one', () => {
    expect(
      toEngineResolution('E1', {
        type: 'continue',
        guidance: 'Waive it.',
        waive: ['plan-T1'],
      }),
    ).toEqual({
      escalationIds: ['E1'],
      action: 'continue',
      guidance: 'Waive it.',
      waive: ['plan-T1'],
    });
    expect(
      toEngineResolution('E1', { type: 'continue', guidance: 'Go on.' }),
    ).not.toHaveProperty('waive');
    expect(
      toEngineResolution('E1', { type: 'continue', guidance: 'Go on.', waive: [] }),
    ).toEqual({ escalationIds: ['E1'], action: 'continue', guidance: 'Go on.' });
  });

  it('gives a plain abort', () => {
    expect(toEngineResolution('E1', { type: 'abort' })).toEqual({
      escalationIds: ['E1'],
      action: 'abort',
    });
  });
});
