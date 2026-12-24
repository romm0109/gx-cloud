import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AiWait } from '../engine/ai-wait.js';
import type { RunnerEnv } from '../env.js';
import { testAiWait } from '../test/ai-wait.js';
import { createAgents } from './index.js';
import { join } from 'node:path';
import { FakePlanner, prdSections } from './fake-planner.js';
import { sliceProblems, type PlannerReply } from './real-planner.js';
import { parseScenario } from './scenario.js';

const REPO_A = {
  runRepoId: 'rr-a',
  fullName: 'acme/api',
  dir: '/w/repos/acme/api',
};
const REPO_B = {
  runRepoId: 'rr-b',
  fullName: 'acme/web',
  dir: '/w/repos/acme/web',
};
const PRD =
  '# Shop\n\nIntro.\n\n## Add the cart\nA cart API.\n\n## Add checkout\nPay with a card.\n\n## Add the receipt page\nShow the receipt.\n';

const plan = async (
  prd: string,
  opts: { tasks?: number; repos?: (typeof REPO_A)[] } = {},
) => {
  const planner = new FakePlanner(
    opts.tasks ? { tasks: opts.tasks, taskSeconds: 1 } : null,
  );
  const result = await planner.plan({ slicing: true, prSize: 'smaller', prd, repos: opts.repos ?? [REPO_A] });
  if (result.kind !== 'tasks') throw new Error('expected tasks');
  return result.tasks;
};

/** Every plan is sliced (run redesign R8): without `scenario.slices`, one slice holds every task. */
describe('FakePlanner', () => {
  it('waits slowPhase.ms before planning when the scenario slows planning down', async () => {
    vi.useFakeTimers();
    try {
      const planner = new FakePlanner({ tasks: 1, taskSeconds: 1, slowPhase: { phase: 'planning', ms: 5_000 } });
      let done = false;
      const result = planner
        .plan({ slicing: true, prSize: 'smaller', prd: PRD, repos: [REPO_A] })
        .then((r) => {
          done = true;
          return r;
        });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await result).kind).toBe('tasks');
    } finally {
      vi.useRealTimers();
    }
  });

  it('makes one task per ## section, task 1 the root and the rest depending on it', async () => {
    expect(await plan(PRD)).toEqual([
      {
        engineTaskId: '1',
        runRepoId: 'rr-a',
        sliceSeq: 1,
        title: 'Add the cart',
        spec: 'A cart API.',
        dependsOn: [],
      },
      {
        engineTaskId: '2',
        runRepoId: 'rr-a',
        sliceSeq: 1,
        title: 'Add checkout',
        spec: 'Pay with a card.',
        dependsOn: ['1'],
      },
      {
        engineTaskId: '3',
        runRepoId: 'rr-a',
        sliceSeq: 1,
        title: 'Add the receipt page',
        spec: 'Show the receipt.',
        dependsOn: ['1'],
      },
    ]);
  });

  it('makes one task for a PRD without sections', async () => {
    expect(await plan('# Fix it\n\nJust fix it.')).toEqual([
      {
        engineTaskId: '1',
        runRepoId: 'rr-a',
        sliceSeq: 1,
        title: 'Build the PRD',
        spec: '# Fix it\n\nJust fix it.',
        dependsOn: [],
      },
    ]);
  });

  it('follows scenario.tasks, adding tasks past the sections', async () => {
    const tasks = await plan(PRD, { tasks: 5 });
    expect(tasks.map((t) => t.title)).toEqual([
      'Add the cart',
      'Add checkout',
      'Add the receipt page',
      'Task 4',
      'Task 5',
    ]);
    expect(tasks[4]).toMatchObject({
      engineTaskId: '5',
      spec: 'Part 5 of the PRD.',
      dependsOn: ['1'],
    });
  });

  it('plans 30 tasks when the scenario asks for 30', async () => {
    const tasks = await plan(PRD, { tasks: 30 });
    expect(tasks).toHaveLength(30);
    expect(tasks.at(-1)).toMatchObject({
      engineTaskId: '30',
      dependsOn: ['1'],
    });
  });

  it('alternates between the run’s repos', async () => {
    expect(
      (await plan(PRD, { repos: [REPO_A, REPO_B] })).map((t) => t.runRepoId),
    ).toEqual(['rr-a', 'rr-b', 'rr-a']);
  });
});

describe('FakePlanner questions and feedback', () => {
  const scenario = {
    taskSeconds: 1,
    clarify: [{ prompt: 'Which currency?', options: ['Euro', 'Dollar'] }],
  };

  it('asks the scenario’s clarify questions first, then plans with the answers', async () => {
    const planner = new FakePlanner(scenario);
    const first = await planner.plan({ slicing: true, prSize: 'smaller', prd: PRD, repos: [REPO_A] });
    expect(first).toEqual({
      kind: 'questions',
      questions: [
        expect.objectContaining({
          kind: 'clarify',
          prompt: 'Which currency?',
          options: [
            { id: 'a', label: 'Euro', detail: '', recommended: true },
            { id: 'b', label: 'Dollar', detail: '', recommended: false },
          ],
        }),
      ],
    });
    const second = await planner.plan({ slicing: true, prSize: 'smaller',
      prd: PRD,
      repos: [REPO_A],
      answers: [{ prompt: 'Which currency?', answer: 'Dollar' }],
    });
    expect(second.kind).toBe('tasks');
  });

  it('adds one task titled after the feedback', async () => {
    const tasks = await new FakePlanner().plan({ slicing: true, prSize: 'smaller',
      prd: PRD,
      repos: [REPO_A],
      feedback: 'Add a README task',
    });
    if (tasks.kind !== 'tasks') throw new Error('expected tasks');
    expect(tasks.tasks.at(-1)).toEqual({
      engineTaskId: '4',
      runRepoId: 'rr-a',
      sliceSeq: 1,
      title: 'Add a README task',
      spec: 'Add a README task',
      dependsOn: ['1'],
    });
  });
});

describe('FakePlanner test cases', () => {
  const WITH_PLAN = [
    '# Shop',
    '## Add the cart',
    'A cart API.',
    '## Test plan',
    '### Add to the cart',
    '1. Open /shop',
    '2. Click Add',
    '- Expected: the cart shows 1 item',
    '### Pay',
    'Pay with a test card.',
    '### Receipt',
    '- Open the receipt',
    '',
  ].join('\n');

  const casesOf = async (prd: string, opts: { repos?: (typeof REPO_A)[]; scenario?: ConstructorParameters<typeof FakePlanner>[0] } = {}) => {
    const result = await new FakePlanner(opts.scenario ?? null).plan({ slicing: true, prSize: 'smaller', prd, repos: opts.repos ?? [REPO_A] });
    if (result.kind !== 'tasks') throw new Error('expected tasks');
    return result.testCases;
  };

  it('makes one case per scenario of the Test plan', async () => {
    expect(await casesOf(WITH_PLAN)).toEqual([
      { id: 'TP-1', title: 'Add to the cart', steps: ['Open /shop', 'Click Add'], expected: 'the cart shows 1 item', runRepoId: 'rr-a', slice: 1 },
      {
        id: 'TP-2',
        title: 'Pay',
        steps: ["Follow the PRD's test plan: Pay"],
        expected: 'It works as the PRD describes',
        runRepoId: 'rr-a',
        slice: 1,
      },
      { id: 'TP-3', title: 'Receipt', steps: ['Open the receipt'], expected: 'It works as the PRD describes', runRepoId: 'rr-a', slice: 1 },
    ]);
  });

  it('gives the cases to each repo in turn, then joint, with several repos', async () => {
    expect((await casesOf(WITH_PLAN, { repos: [REPO_A, REPO_B] }))?.map((c) => c.runRepoId)).toEqual(['rr-a', 'rr-b', null]);
  });

  it('has no cases without a Test plan, or with scenario.testCases false', async () => {
    expect(await casesOf(PRD)).toEqual([]);
    expect(await casesOf(WITH_PLAN, { scenario: { taskSeconds: 1, testCases: false } })).toEqual([]);
  });

  it('reads a Test plan without ### scenarios as one case', async () => {
    const cases = await casesOf('# X\n\n## Test scenarios\n- Run it\n- Check the output\n');
    expect(cases).toEqual([
      expect.objectContaining({ id: 'TP-1', title: 'The test plan', steps: ['Run it', 'Check the output'] }),
    ]);
  });
});

describe('FakePlanner with slicing', () => {
  const sliced = async (
    scenario: ConstructorParameters<typeof FakePlanner>[0],
    repos = [REPO_A],
    prd = PRD,
  ) => {
    const planner = new FakePlanner(scenario);
    const result = await planner.plan({ slicing: true, prSize: 'smaller', prd, repos });
    if (result.kind !== 'tasks') throw new Error('expected tasks');
    return { ...result, rejected: planner.rejected };
  };

  it('plans one slice holding every task without scenario.slices', async () => {
    const r = await sliced(null, [REPO_A], `${PRD}\n## Test plan\n### Buy\n- Add an item\nExpected: it is in the cart\n`);
    expect(r.slices).toEqual([
      { seq: 1, title: 'Shop', summary: 'Everything the PRD asks for.', parentSeq: null, prdExcerpt: expect.stringContaining('# Shop'), repos: ['rr-a'] },
    ]);
    expect(r.tasks.every((t) => t.sliceSeq === 1)).toBe(true);
    expect(r.testCases!.map((c) => [c.id, c.slice])).toEqual([['TP-1', 1]]);
    expect(r.rejected).toEqual([]);
  });

  it('plans scenario.slices: a forest with one case per task by default', async () => {
    const r = await sliced(
      {
        taskSeconds: 1,
        slices: [
          { seq: 1, title: 'Store items', tasks: 2 },
          { seq: 2, tasks: 2, testCases: 1 },
          { seq: 3, parent: 1, tasks: 1 },
        ],
      },
      [REPO_A],
    );
    expect(r.slices).toEqual([
      { seq: 1, title: 'Store items', summary: 'What slice 1 builds works.', parentSeq: null, prdExcerpt: 'Slice 1 (Store items): what slice 1 builds works.', repos: ['rr-a'] },
      { seq: 2, title: 'Slice 2', summary: 'What slice 2 builds works.', parentSeq: null, prdExcerpt: 'Slice 2: what slice 2 builds works.', repos: ['rr-a'] },
      { seq: 3, title: 'Slice 3', summary: 'What slice 3 builds works.', parentSeq: 1, prdExcerpt: 'Slice 3: what slice 3 builds works.', repos: ['rr-a'] },
    ]);
    expect(r.tasks.map((t) => [t.engineTaskId, t.sliceSeq, t.dependsOn])).toEqual([
      ['1', 1, []],
      ['2', 1, ['1']],
      ['3', 2, []],
      ['4', 2, ['3']],
      ['5', 3, []],
    ]);
    expect(r.testCases!.map((c) => [c.id, c.slice])).toEqual([
      ['TP-1', 1],
      ['TP-2', 1],
      ['TP-3', 2],
      ['TP-4', 3],
    ]);
  });

  it('puts a slice’s tasks in its repos, by full name, short name or index', async () => {
    const r = await sliced(
      {
        taskSeconds: 1,
        slices: [
          { seq: 1, tasks: 1, repos: ['acme/api'] },
          { seq: 2, parent: 1, tasks: 2, repos: [1] },
          { seq: 3, tasks: 2, repos: ['api', 'web'] },
        ],
      },
      [REPO_A, REPO_B],
    );
    expect(r.slices!.map((s) => [s.seq, s.repos])).toEqual([
      [1, ['rr-a']],
      [2, ['rr-b']],
      [3, ['rr-a', 'rr-b']],
    ]);
    expect(r.tasks.map((t) => [t.engineTaskId, t.runRepoId, t.dependsOn])).toEqual([
      ['1', 'rr-a', []],
      ['2', 'rr-b', []],
      ['3', 'rr-b', ['2']],
      ['4', 'rr-a', []],
      ['5', 'rr-b', []],
    ]);
  });

  const forest = [
    { seq: 1, tasks: 2 },
    { seq: 2, tasks: 1 },
    { seq: 3, parent: 1, tasks: 1 },
  ];
  it.each([
    ['missing', 'The plan has no slices.'],
    ['unknownParent', 'Slice 3 has unknown parent 4.'],
    ['cycle', "The slices' parents have a cycle."],
    ['emptySlice', 'Slice 4 has no tasks.'],
    ['siblingDependency', "Task 5 (slice 4) depends on task 1 (slice 1), which isn't in slice 4 or below it."],
  ] as const)('sends a first reply with %s slices back, then takes the valid one', async (how, message) => {
    const r = await sliced({ taskSeconds: 1, slices: forest, invalidSlicesFirst: how });
    expect(r.rejected).toEqual([message]);
    expect(r.slices).toHaveLength(3);
    expect(r.tasks).toHaveLength(4);
  });
});

describe('FakePlanner scenarios for smarter slice separation (TP-2, TP-5, TP-6)', () => {
  const fixture = (name: string) => readFileSync(join(import.meta.dirname, '__fixtures__', name), 'utf8');
  const onboardingPrd = fixture('onboarding-prd.md');
  const smallPrd = fixture('small-prd.md');
  const planSliced = async (prd: string) => {
    const planner = new FakePlanner(parseScenario(prd));
    const r = await planner.plan({ slicing: true, prSize: 'smaller', prd, repos: [REPO_A] });
    if (r.kind !== 'tasks') throw new Error('expected tasks');
    return { planner, r };
  };

  it('TP-2: the onboarding PRD gives 2-4 fuller slices, accepted on the first reply', async () => {
    const { planner, r } = await planSliced(onboardingPrd);
    expect(planner.rejected).toEqual([]);
    expect(r.tasks).toHaveLength(10);
    expect(r.slices!.length).toBeGreaterThanOrEqual(2);
    expect(r.slices!.length).toBeLessThanOrEqual(4);
    const perSlice = r.slices!.map((s) => r.tasks.filter((t) => t.sliceSeq === s.seq).length);
    expect(perSlice.filter((n) => n >= 3).length).toBeGreaterThanOrEqual(perSlice.length / 2);
  });

  it('TP-2: every 1-2-task slice has a reason, and the reply passes sliceProblems', async () => {
    const scenario = parseScenario(onboardingPrd)!;
    const planner = new FakePlanner(scenario);
    const reply = (planner as unknown as {
      sliceReply(i: unknown, s: unknown, d: string): PlannerReply;
    }).sliceReply(
      { prd: onboardingPrd, repos: [REPO_A] },
      prdSections(onboardingPrd),
      '',
    );
    expect(sliceProblems(reply)).toBeNull();
    for (const sl of reply.slices!) {
      const n = reply.tasks.filter((t) => t.slice === sl.seq).length;
      if (n <= 2) expect((sl.reason ?? '').trim()).not.toBe('');
    }
    expect(reply.tasks.every((t) => (t.files ?? []).length > 0)).toBe(true);
  });

  it('TP-2: after planResult no two siblings share a declared file', async () => {
    const scenario = parseScenario(onboardingPrd)!;
    const filesOfSlice = (seq: number) =>
      new Set(scenario.slices!.find((s) => s.seq === seq)!.files!.flat());
    const { r } = await planSliced(onboardingPrd);
    for (const a of r.slices!)
      for (const b of r.slices!) {
        if (a.seq >= b.seq || a.parentSeq !== b.parentSeq) continue;
        const shared = [...filesOfSlice(a.seq)].filter((f) => filesOfSlice(b.seq).has(f));
        expect(shared).toEqual([]);
      }
  });

  it('rejects siblings that share a declared file (R8), and accepts parent and child', async () => {
    const prd = `# P\n\n## A\na\n\n## B\nb\n`;
    const slices = (parent: number | null) => ({
      taskSeconds: 1,
      slices: [
        { seq: 1, tasks: 1, files: [['src/x.ts']] },
        { seq: 2, tasks: 1, parent, files: [['src/x.ts']] },
      ],
    });
    await expect(new FakePlanner(slices(null)).plan({ slicing: true, prSize: 'smaller', prd, repos: [REPO_A] })).rejects.toThrow(/Slices 1 and 2 both change src\/x\.ts/);
    const r = await new FakePlanner(slices(1)).plan({ slicing: true, prSize: 'smaller', prd, repos: [REPO_A] });
    if (r.kind !== 'tasks') throw new Error('expected tasks');
    expect(r.slices!.map((s) => s.parentSeq)).toEqual([null, 1]);
  });

  it('TP-5: the small PRD is one root slice holding every task', async () => {
    const { planner, r } = await planSliced(smallPrd);
    expect(planner.rejected).toEqual([]);
    expect(r.slices).toHaveLength(1);
    expect(r.slices![0]!.parentSeq).toBeNull();
    expect(r.tasks).toHaveLength(3);
    expect(r.tasks.every((t) => t.sliceSeq === 1)).toBe(true);
  });

});

describe('FakePlanner without slicing', () => {
  it('returns the tasks and test cases with no slices', async () => {
    const prd = `${PRD}\n## Test plan\n\n### Pay\n- Pay with a card\nExpected: paid\n`;
    const result = await new FakePlanner({ taskSeconds: 1, invalidSlicesFirst: 'missing' }).plan({
      slicing: false,
      prSize: 'bigger',
      prd,
      repos: [REPO_A, REPO_B],
    });
    if (result.kind !== 'tasks') throw new Error('expected tasks');
    expect(result.slices).toBeUndefined();
    expect(result.tasks.map((t) => [t.engineTaskId, t.runRepoId, t.sliceSeq])).toEqual([
      ['1', 'rr-a', undefined],
      ['2', 'rr-b', undefined],
      ['3', 'rr-a', undefined],
    ]);
    expect(result.testCases!.map((c) => [c.id, c.slice])).toEqual([['TP-1', undefined]]);
  });
});

describe('the fake planner’s gateway call', () => {
  let server: Server;
  let base: string;
  let answers: number[] = [];
  let calls = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume();
      calls++;
      const status = answers.shift() ?? 200;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(status === 200 ? '{"object":"list","data":[]}' : '{"error":{"type":"rate_limit_error"}}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => {
    calls = 0;
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => vi.restoreAllMocks());

  const agents = (aiWait?: AiWait) =>
    createAgents({ ENGINE: 'fake', GX_RUN_TOKEN: 'run-token', GX_GENERATION: 1 } as RunnerEnv, null, {
      workdir: '/w',
      config: () => ({ strongModel: 'm', prd: PRD, provider: 'codex', gateway: { openaiBaseUrl: `${base}/openai` } as never }),
      secrets: () => [],
      ...(aiWait ? { aiWait: () => aiWait } : {}),
    });

  it('waits when the gateway answers 429 and calls again, then plans', async () => {
    const ai = testAiWait();
    answers = [429, 429];
    const result = await agents(ai.wait).planner.plan({ slicing: true, prSize: 'smaller', prd: PRD, repos: [REPO_A] });
    expect(result.kind).toBe('tasks');
    expect(calls).toBe(3);
    expect(ai.events.filter((e) => e.type === 'ai_waiting')).toEqual([
      { type: 'ai_waiting', status: 429, step: 'planner' },
      { type: 'ai_waiting', status: 429, step: 'planner' },
    ]);
  });

  it('fails on a 429 without an AI wait', async () => {
    answers = [429];
    await expect(
      agents().planner.plan({ slicing: true, prSize: 'smaller', prd: PRD, repos: [REPO_A] }),
    ).rejects.toThrow(/API Error: 429/);
    expect(calls).toBe(1);
  });
});
