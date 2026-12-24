import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunnerEvent } from '@graph-execution-cloud/contracts';
import { parseScenario } from '../agents/scenario.js';
import { FakeEngine, resetFakeEnginePeak } from '../engine/fake-engine.js';
import {
  approvalCommand,
  bareRepo,
  repoConfig,
  startGitServer,
  tempDir,
  testContext,
  type QuestionOpened,
} from '../test/helpers.js';
import { clonePhase } from './clone.js';
import { planPhase } from './plan.js';
import { runPhase } from './run.js';
import { wrapUpPhase } from './wrap-up.js';

const TOKEN = 'gxr_planner_scenarios_token_42';
const fixture = (name: string) => readFileSync(join(import.meta.dirname, '../agents/__fixtures__', name), 'utf8');

type Finished = Extract<RunnerEvent, { type: 'finished' }>;

describe('planner scenarios through planning, running and publishing (fake engine)', () => {
  let t: ReturnType<typeof tempDir>;
  let server: Awaited<ReturnType<typeof startGitServer>>;
  beforeEach(async () => {
    resetFakeEnginePeak();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    t = tempDir();
    server = await startGitServer(`${t.dir}/remote`, TOKEN);
  });
  afterEach(async () => {
    await server.close();
    t.cleanup();
    vi.restoreAllMocks();
  });

  async function setUp(opts: {
    prd: string;
    taskApproval?: boolean;
    respond?: (q: QuestionOpened) => ReturnType<typeof approvalCommand>;
    /** Adds `acme/web` as a second run repo. */
    secondRepo?: boolean;
    slicePrs?: boolean;
  }) {
    const base = await bareRepo(`${t.dir}/remote`, 'acme/api', { 'README.md': '# api\n' });
    const repo = repoConfig({ baseSha: base, headBranch: 'gx/run_test' });
    const repos = [repo];
    if (opts.secondRepo) {
      const webBase = await bareRepo(`${t.dir}/remote`, 'acme/web', { 'README.md': '# web\n' });
      repos.push(repoConfig({ runRepoId: '0190a3b4-0000-7000-8000-000000000002', fullName: 'acme/web', baseSha: webBase, headBranch: 'gx/run_test' }));
    }
    const r = testContext({
      workdir: `${t.dir}/work`,
      repos,
      gitUrl: server.url,
      token: TOKEN,
      prd: opts.prd,
      scenario: parseScenario(opts.prd),
      agentsAtOnce: 3,
      taskApproval: opts.taskApproval,
      respond: opts.respond,
      ...(opts.slicePrs === undefined ? {} : { slicePrs: opts.slicePrs }),
    });
    await clonePhase(r.ctx);
    r.events.length = 0;
    return { ...r, repo, repos };
  }

  const ofType = <T extends RunnerEvent['type']>(events: RunnerEvent[], type: T) =>
    events.filter((e): e is Extract<RunnerEvent, { type: T }> => e.type === type);

  it('without slicePrs, the plan is one slice holding every task and case', async () => {
    const prd = '# Shop\n\n## Add the cart\nA cart API.\n\n## Add checkout\nPay.\n\n## Add the receipt page\nShow it.\n\n## Test plan\n\n### Pay\n- Pay with a card\nExpected: paid\n\n### Receipt\n- Open the receipt\nExpected: it shows\n';
    const s = await setUp({ prd, secondRepo: true, slicePrs: false });
    await planPhase(s.ctx);
    const [planned] = ofType(s.events, 'tasks_planned');
    const ids = s.repos.map((r) => r.runRepoId);
    expect(new Set(planned!.tasks.map((t) => t.runRepoId))).toEqual(new Set(ids));
    expect(planned!.tasks).toHaveLength(3);
    expect(planned!.slices).toEqual([
      { seq: 1, title: s.ctx.config.title, summary: 'Everything the PRD asks for.', parentSeq: null, prdExcerpt: prd, repos: ids },
    ]);
    expect(planned!.tasks.every((t) => t.sliceSeq === 1)).toBe(true);
    expect(planned!.testCases).toHaveLength(2);
    expect(planned!.testCases!.every((c) => c.slice === 1)).toBe(true);
    expect(s.ctx.state.slices).toHaveLength(1);
    expect([...s.ctx.state.tasks.values()].every((t) => t.sliceSeq === 1)).toBe(true);
    expect(s.ctx.state.testCases!.every((c) => c.slice === 1)).toBe(true);
  });

  it('with slicePrs, a plan without slices is rejected', async () => {
    const s = await setUp({ prd: fixture('small-prd.md'), slicePrs: true });
    vi.spyOn(s.ctx.agents.planner, 'plan').mockResolvedValue({
      kind: 'tasks',
      tasks: [{ engineTaskId: '1', runRepoId: s.repo.runRepoId, title: 'T', spec: 'S', dependsOn: [] }],
      testCases: [],
    });
    await expect(planPhase(s.ctx)).rejects.toThrow('The plan has no slices.');
  });

  it('TP-5: the small PRD publishes one slice and one bundle per touched repo, on gx/<run-id>-s1', async () => {
    const s = await setUp({ prd: fixture('small-prd.md') });
    await planPhase(s.ctx);
    expect(s.ctx.state.slices).toHaveLength(1);
    await runPhase(s.ctx);
    await wrapUpPhase(s.ctx);

    const ready = ofType(s.events, 'slice_ready');
    expect(ready.map((e) => e.sliceSeq)).toEqual([1]);
    expect(ready[0]!.repos).toHaveLength(1);
    const bundles = s.uploads.filter((u) => u.input.kind === 'slice_bundle');
    expect(bundles).toHaveLength(1);
    expect(bundles[0]!.body).toContain('refs/heads/gx/run_test-s1');
    const f = ofType(s.events, 'finished')[0] as Finished;
    expect(f.outcome).toBe('done');
  });

  it('R8: a slice’s engine gets its excerpt plus Problem and Non-goals, not the whole PRD', async () => {
    const prd = `# Feature

## Problem

The problem text.

## Non-goals

The non-goals text.

## Goals

Everything else.

<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 1, "title": "First"}, {"seq": 2, "parent": 1, "tasks": 1, "title": "Second"}]} -->
`;
    const s = await setUp({ prd });
    const start = vi.spyOn(FakeEngine.prototype, 'start');
    await planPhase(s.ctx);
    const excerpts = s.ctx.state.slices!.map((sl) => sl.prdExcerpt);
    expect(excerpts[0]).toContain('Slice 1');
    await runPhase(s.ctx);
    const specs = start.mock.calls.map((c) => c[0].prd ?? '');
    expect(specs).toHaveLength(2);
    for (const [i, spec] of specs.entries()) {
      expect(spec).toContain('The problem text.');
      expect(spec).toContain('The non-goals text.');
      expect(spec).toContain(excerpts[i]!);
      expect(spec).not.toContain('Everything else.');
    }
    expect(specs[0]).not.toContain('Slice 2');
  });

  it('TP-6 step 2: a sliced run with approval on asks about tasks only', async () => {
    const s = await setUp({
      prd: fixture('onboarding-prd.md'),
      taskApproval: true,
      respond: (q) => approvalCommand(q.questionId, true),
    });
    await planPhase(s.ctx);
    const q = ofType(s.events, 'question_opened').find((e) => e.kind === 'approval')!;
    expect(q.prompt).toBe('Approve the 10 planned tasks?');
    expect(JSON.stringify([q.prompt, q.reason, q.options, q.recommendationReason])).not.toMatch(/slice/i);
    expect(s.ctx.state.slices!.length).toBeGreaterThanOrEqual(2);
  });
});
