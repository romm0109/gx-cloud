import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunnerEvent, SetupSpec } from '@graph-execution-cloud/contracts';
import { git } from '../git.js';
import { repoDir } from '../repos.js';
import {
  bareRepo,
  repoConfig,
  sh,
  startGitServer,
  tempDir,
  testContext,
  writeFiles,
} from '../test/helpers.js';
import { clonePhase } from './clone.js';
import { addSetupFile, skipsFinalReview, wrapUpPhase } from './wrap-up.js';

const TOKEN = 'gxr_wrap_up_test_token_42';

const spec = (s: Partial<SetupSpec>): SetupSpec => ({
  runtime: {},
  install: [],
  build: [],
  lint: [],
  test: [],
  env: {},
  secrets: [],
  ...s,
});

type Finished = Extract<RunnerEvent, { type: 'finished' }>;

/**
 * The run's end (run redesign R8): every run is sliced, so the wrap-up reports `finished` with each
 * repo's start base and no run bundle (`wrap-up-slices.spec.ts` covers the slices' bundles).
 */
describe('wrapUpPhase', () => {
  let t: ReturnType<typeof tempDir>;
  let server: Awaited<ReturnType<typeof startGitServer>>;
  beforeEach(async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    t = tempDir();
    server = await startGitServer(`${t.dir}/remote`, TOKEN);
  });
  afterEach(async () => {
    await server.close();
    t.cleanup();
    vi.restoreAllMocks();
  });

  /** Pushes a commit of `files` to the remote's main. */
  async function moveBase(
    files: Record<string, string>,
    fullName = 'acme/api',
  ) {
    const work = `${t.dir}/later-${Math.random().toString(36).slice(2)}`;
    await sh(['clone', '--quiet', `${t.dir}/remote/${fullName}.git`, work]);
    writeFiles(work, files);
    await sh(['add', '-A'], work);
    await sh(['commit', '--quiet', '-m', 'Base moved'], work);
    await sh(['push', '--quiet', 'origin', 'HEAD:main'], work);
    return sh(['rev-parse', 'HEAD'], work);
  }

  /** Clones the repo and commits `files` on the run's branch, as a task would. */
  async function setUp(
    opts: {
      files?: Record<string, string>;
      taskFiles?: Record<string, string>;
      scenario?: Parameters<typeof testContext>[0]['scenario'];
    } = {},
  ) {
    const base = await bareRepo(
      `${t.dir}/remote`,
      'acme/api',
      opts.files ?? { 'src/app.ts': 'export const a = 1;\n' },
    );
    const repo = repoConfig({ baseSha: base, headBranch: 'gx/run_test' });
    const r = testContext({
      workdir: `${t.dir}/work`,
      repos: [repo],
      gitUrl: server.url,
      token: TOKEN,
      scenario: opts.scenario ?? null,
    });
    await clonePhase(r.ctx);
    r.events.length = 0;
    const dir = repoDir(r.ctx, 'acme/api');
    if (opts.taskFiles) {
      writeFiles(dir, opts.taskFiles);
      await sh(['add', '-A'], dir);
      await sh(['commit', '--quiet', '-m', 'Task 1'], dir);
    }
    return { ...r, repo, base, dir };
  }

  const finished = (events: RunnerEvent[]) =>
    events.find((e): e is Finished => e.type === 'finished')!;

  it('adds .gx/setup.json only when the setup came from the setup agent', async () => {
    const agentSpec = spec({
      install: ['npm install'],
      test: ['npm test'],
      env: { TOKEN: 'secret-value-1' },
    });
    const a = await setUp({ taskFiles: { 'src/x.ts': 'x\n' } });
    a.ctx.secrets = ['secret-value-1'];
    a.ctx.state.setups.set(a.repo.runRepoId, {
      spec: agentSpec,
      baselineFailures: [],
      source: 'agent',
    });
    // A root slice adds it before its bundle (`prepareSlice`).
    expect(await addSetupFile(a.ctx, a.repo)).toBe(true);
    const written = JSON.parse(
      readFileSync(join(a.dir, '.gx/setup.json'), 'utf8'),
    );
    expect(written).toEqual({ ...agentSpec, env: {} });
    expect(readFileSync(join(a.dir, '.gx/setup.json'), 'utf8')).toBe(
      `${JSON.stringify({ ...agentSpec, env: {} }, null, 2)}\n`,
    );
    expect(
      (await git(['log', '-1', '--format=%s'], { cwd: a.dir })).trim(),
    ).toBe('Add gx setup file');
  });

  it('doesn’t add .gx/setup.json for a saved setup', async () => {
    const b = await setUp({ taskFiles: { 'src/x.ts': 'x\n' } });
    b.ctx.state.setups.set(b.repo.runRepoId, {
      spec: spec({ test: ['npm test'] }),
      baselineFailures: [],
      source: 'saved',
    });
    expect(await addSetupFile(b.ctx, b.repo)).toBe(false);
  });

  it('keeps an existing .gx/setup.json', async () => {
    const s = await setUp({
      files: { '.gx/setup.json': '{}\n' },
      taskFiles: { 'src/x.ts': 'x\n' },
    });
    s.ctx.state.setups.set(s.repo.runRepoId, {
      spec: spec({}),
      baselineFailures: [],
      source: 'agent',
    });
    expect(await addSetupFile(s.ctx, s.repo)).toBe(false);
    expect(readFileSync(join(s.dir, '.gx/setup.json'), 'utf8')).toBe('{}\n');
  });

  it('sends no bundle for a repo without changes', async () => {
    const s = await setUp();
    await wrapUpPhase(s.ctx);
    expect(finished(s.events).repos[0]).toMatchObject({
      bundleKey: null,
      finalBaseSha: s.base,
    });
    expect(s.uploads).toEqual([]);
  });

  it('is partial when a task is dropped', async () => {
    const s = await setUp({ taskFiles: { 'src/x.ts': 'x\n' } });
    s.ctx.state.tasks.set('t1', {
      engineTaskId: 't1',
      runRepoId: s.repo.runRepoId,
      title: 'A',
      spec: '',
      dependsOn: [],
      state: 'merged',
    });
    s.ctx.state.tasks.set('t2', {
      engineTaskId: 't2',
      runRepoId: s.repo.runRepoId,
      title: 'B',
      spec: '',
      dependsOn: [],
      state: 'dropped',
    });
    s.ctx.state.notDone = ['t2'];
    await wrapUpPhase(s.ctx);
    expect(finished(s.events)).toMatchObject({
      outcome: 'partial',
      notDone: ['t2'],
    });
  });

  it('sends the test plan, and is partial with the repo’s reason when a case still fails (PRD 7.4)', async () => {
    const s = await setUp({ taskFiles: { 'src/x.ts': 'x\n' } });
    s.ctx.state.tasks.set('t1', { engineTaskId: 't1', runRepoId: s.repo.runRepoId, title: 'A', spec: '', dependsOn: [], state: 'merged' });
    const testPlan = {
      passed: 0,
      failed: 1,
      blocked: 0,
      cases: [{ id: 'TP-2', title: 'Create an item', repo: 'acme/api', verdict: 'fail' as const }],
    };
    s.ctx.state.testPlan = testPlan;
    s.ctx.state.notDoneRepos = [{ runRepoId: s.repo.runRepoId, reason: 'Test case TP-2 failed: Create an item' }];
    await wrapUpPhase(s.ctx);
    const e = finished(s.events);
    expect(e).toMatchObject({ outcome: 'partial', notDone: [], testPlan });
    expect(e.reason).toBeUndefined();
    expect(e.repos[0]).toMatchObject({ notDoneReason: 'Test case TP-2 failed: Create an item' });
  });

  it('builds on the start base after a cancel', async () => {
    const s = await setUp({ taskFiles: { 'src/x.ts': 'x\n' } });
    await moveBase({ 'docs/new.md': '# new\n' });
    s.ctx.state.stopReason = 'user_cancelled';
    s.ctx.state.stopped = true;
    await wrapUpPhase(s.ctx);
    expect(finished(s.events)).toMatchObject({
      outcome: 'partial',
      reason: 'user_cancelled',
      repos: [{ finalBaseSha: s.base }],
    });
    expect(skipsFinalReview(s.ctx)).toBe(true);
  });

  it('builds on the start base after a compute-limit stop', async () => {
    const s = await setUp({ taskFiles: { 'src/x.ts': 'x\n' } });
    await moveBase({ 'docs/new.md': '# new\n' });
    s.ctx.state.stopReason = 'compute_limit';
    s.ctx.state.notDone = ['t9'];
    await wrapUpPhase(s.ctx);
    expect(finished(s.events)).toMatchObject({
      outcome: 'partial',
      reason: 'compute_limit',
      repos: [{ finalBaseSha: s.base }],
    });
  });
});
