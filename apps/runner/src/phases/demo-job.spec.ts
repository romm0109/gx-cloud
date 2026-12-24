import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DemoJobConfig, RunnerEvent } from '@graph-execution-cloud/contracts';
import { FakeDemoAgent } from '../agents/fake-demo-agent.js';
import { repoDir } from '../repos.js';
import { repoConfig, sh, tempDir, testContext, writeFiles } from '../test/helpers.js';
import { clonePhase } from './clone.js';
import {
  DEMO_JOB_PHASES,
  demoBasePhase,
  demoInitPhase,
  demoRecordPhase,
  demoSetupPhase,
  isDemoJob,
} from './demo-job.js';
import { runPhases, runRunner } from './index.js';

const EMPTY_SETUP = {
  runtime: {},
  install: [],
  build: [],
  lint: [],
  test: [],
  env: {},
  secrets: [],
};

describe('a demo sandbox’s job (R13, fake demo agent)', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    t = tempDir();
  });
  afterEach(() => {
    t.cleanup();
    vi.restoreAllMocks();
  });

  /**
   * A run repo at the run's base, with slice 1's bundle (one commit on `gx/run_test-s1`) and slice
   * 2's (one more on `gx/run_test-s2`) as the server hands them over; the sandbox shows slice 2.
   */
  async function demoContext(scenario: Record<string, unknown> = {}) {
    const repo = repoConfig({ headBranch: 'gx/run_test', savedSetup: EMPTY_SETUP });
    const { ctx, events, uploads } = testContext({
      workdir: t.dir,
      repos: [repo],
      scenario: { taskSeconds: 0, demo: { api: true }, ...scenario },
    });
    const dir = repoDir(ctx, repo.fullName);
    await sh(['init', '--quiet', '-b', repo.headBranch, dir]);
    writeFiles(dir, { 'README.md': '# api\n' });
    await sh(['add', '-A'], dir);
    await sh(['commit', '--quiet', '-m', 'Initial commit'], dir);
    const base = await sh(['rev-parse', 'HEAD'], dir);
    ctx.config.repos[0]!.baseSha = base;

    const other = join(t.dir, 'slices');
    await sh(['clone', '--quiet', dir, other]);
    await sh(['checkout', '--quiet', '-b', `${repo.headBranch}-s1`], other);
    writeFiles(other, { 'parent.txt': 'from slice 1\n' });
    await sh(['add', '-A'], other);
    await sh(['commit', '--quiet', '-m', 'Slice 1 work'], other);
    await sh(['checkout', '--quiet', '-b', `${repo.headBranch}-s2`], other);
    writeFiles(other, { 'keys.ts': 'export const keys = [];\n' });
    await sh(['add', '-A'], other);
    await sh(['commit', '--quiet', '-m', 'Slice 2 work'], other);
    const bundle = (seq: number) => {
      const file = join(t.dir, `s${seq}.bundle`);
      return sh(['bundle', 'create', '--quiet', file, `^${base}`, `${repo.headBranch}-s${seq}`], other).then(
        () => file,
      );
    };
    const parent = await bundle(1);
    const own = await bundle(2);
    (ctx.api as unknown as { downloadToFile: unknown }).downloadToFile = async (
      url: string,
      file: string,
    ) => {
      copyFileSync(url, file);
      return { bytes: null };
    };

    const demo: DemoJobConfig = {
      seq: 2,
      title: 'API keys',
      summary: 'Add an API key from Settings.',
      prdExcerpt: '## Goals\nAPI keys.',
      repos: [{ runRepoId: repo.runRepoId, url: own, parent: { sliceSeq: 1, url: parent } }],
      tasks: [
        {
          engineTaskId: '3',
          runRepoId: repo.runRepoId,
          title: 'Task 3',
          spec: 'Spec 3',
          dependsOn: [],
          summary: 'Added the keys endpoint.',
        },
      ],
      budgetMs: 40 * 60_000,
    };
    ctx.config = { ...ctx.config, job: 'demo', demo };
    return { ctx, events, uploads, dir, repo };
  }

  // The repo is already in the work folder here: no clone.
  const jobPhases = [demoInitPhase, demoBasePhase, demoSetupPhase, demoRecordPhase];
  const of = <T extends RunnerEvent['type']>(events: RunnerEvent[], type: T) =>
    events.filter((e): e is Extract<RunnerEvent, { type: T }> => e.type === type);

  it('is picked for a demo job and runs its phases in order', async () => {
    const { ctx } = await demoContext();
    expect(isDemoJob(ctx)).toBe(true);
    expect(DEMO_JOB_PHASES).toEqual([
      demoInitPhase,
      clonePhase,
      demoBasePhase,
      demoSetupPhase,
      demoRecordPhase,
    ]);
    const ran: string[] = [];
    await runRunner(ctx, {
      startCommandLoop: () => {},
      phases: DEMO_JOB_PHASES.map((p) => {
        const named = async () => {
          ran.push(p.name);
        };
        Object.defineProperty(named, 'name', { value: p.name });
        return named;
      }),
    });
    expect(ran).toEqual([
      'demoInitPhase',
      'clonePhase',
      'demoBasePhase',
      'demoSetupPhase',
      'demoRecordPhase',
    ]);
  });

  it('checks out the slice, records its demo, reports demo_finished and ends the job', async () => {
    const { ctx, events, uploads, dir, repo } = await demoContext();
    await runPhases(ctx, jobPhases);

    // The slice's branch, stacked on its parent's.
    expect(await sh(['rev-parse', '--abbrev-ref', 'HEAD'], dir)).toBe(`${repo.headBranch}-s2`);
    expect(ctx.config.prd).toBe('## Goals\nAPI keys.');

    const done = of(events, 'demo_finished');
    expect(done).toEqual([
      {
        type: 'demo_finished',
        sliceSeq: 2,
        demo: { status: 'recorded', reason: null, detail: null, manifestKey: expect.any(String) },
        repos: [],
      },
    ]);
    // Uploaded once, with its slice; no `.gx/demo.md` (a slice's demo commits none).
    expect(uploads.filter((u) => u.input.kind === 'demo_manifest')).toEqual([
      expect.objectContaining({ input: { kind: 'demo_manifest', sliceSeq: 2 } }),
    ]);
    expect(uploads.some((u) => u.input.kind === 'demo_file')).toBe(false);
    const manifest = JSON.parse(uploads.find((u) => u.input.kind === 'demo_manifest')!.body);
    // Only the slice's own task, and only its own change counted.
    expect(manifest.plan).toContain('Slice 2 (API keys)');
    expect(manifest.plan).toContain('Task 3');
    expect(events.at(-1)?.type).toBe('demo_finished');
    expect(ctx.state.jobDone).toBe(true);
  });

  it('demoFails: a demo sandbox whose attempt is at most n reports a failed demo', async () => {
    const first = await demoContext({ demoFails: 1 });
    first.ctx.agents.demoAgent = new FakeDemoAgent(first.ctx.scenario, 1);
    await runPhases(first.ctx, jobPhases);
    expect(of(first.events, 'demo_finished')).toMatchObject([
      { sliceSeq: 2, demo: { status: 'skipped', reason: 'agent_failed', detail: 'fake demo failure' } },
    ]);
    expect(first.ctx.state.jobDone).toBe(true);

    t.cleanup();
    t = tempDir();
    const second = await demoContext({ demoFails: 1 });
    second.ctx.agents.demoAgent = new FakeDemoAgent(second.ctx.scenario, 2);
    await runPhases(second.ctx, jobPhases);
    expect(of(second.events, 'demo_finished')).toMatchObject([
      { sliceSeq: 2, demo: { status: 'recorded' } },
    ]);
  });
});
