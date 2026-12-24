import { fakeClaude } from '../test/fake-claude.js';

const claude = vi.hoisted(() => ({
  fake: null as ReturnType<
    typeof import('../test/fake-claude.js').fakeClaude
  > | null,
}));
// `codex` is the real fake binary on PATH (`fake-codex.ts`); everything else is `fake-claude`.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...a: Parameters<ReturnType<typeof fakeClaude>['spawn']>) =>
      a[0] === 'codex'
        ? (actual.spawn as (...x: unknown[]) => unknown)(...a)
        : claude.fake!.spawn(...a),
  };
});

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgents } from './index.js';
import { fakeCodex, type FakeCodex } from '../test/fake-codex.js';
import { tempDir, testContext } from '../test/helpers.js';
import { prepareCodexApiKey } from '../phases/sign-in.js';
import type { Agents } from './types.js';
import { RealDemoAgent } from './real-demo-agent.js';
import { HELD_BACK_OPTIONS, RealArbiter } from './real-arbiter.js';
import { planProblems, RealPlanner, testPlanProblems } from './real-planner.js';
import { RealSetupAgent } from './real-setup-agent.js';
import {
  DemoAgentError,
  type Autonomy,
  type DemoInput,
  type EscalationInput,
} from './types.js';

const opts = {
  workdir: '/work',
  secrets: () => ['s3cret-value'],
  timeoutMs: 5000,
};
const json = (v: unknown) => JSON.stringify(v);
const prompts = () => claude.fake!.calls.map((c) => c.args[1] ?? c.stdin);

beforeEach(() => {
  claude.fake = fakeClaude();
});

describe('RealSetupAgent', () => {
  it('lets Claude run commands in the repo and returns a valid setup', async () => {
    claude.fake!.replies.push(
      json({
        runtime: { node: '22' },
        install: ['npm ci'],
        build: [],
        lint: ['npm run lint'],
        test: ['npm test'],
        secrets: ['STRIPE_KEY'],
      }),
    );
    const spec = await new RealSetupAgent(opts).detect('/work/repos/acme/api');
    expect(spec).toEqual({
      runtime: { node: '22' },
      install: ['npm ci'],
      build: [],
      lint: ['npm run lint'],
      test: ['npm test'],
      env: {},
      secrets: ['STRIPE_KEY'],
    });
    const call = claude.fake!.calls[0]!;
    expect(call.opts.cwd).toBe('/work/repos/acme/api');
    expect(call.args).toContain('--dangerously-skip-permissions');
    expect(call.args[1]).toContain('`acme/api`');
  });

  it('retries an invalid reply once, then reports it', async () => {
    claude.fake!.replies.push(
      'I could not figure it out.',
      json({ secrets: ['lower-case'] }),
    );
    await expect(
      new RealSetupAgent(opts).detect('/work/repos/acme/api'),
    ).rejects.toThrow(/setup agent's reply was invalid twice/);
    expect(claude.fake!.calls).toHaveLength(2);
  });
});

describe('RealPlanner', () => {
  const repos = [
    { runRepoId: 'r-api', fullName: 'acme/api', dir: '/work/repos/acme/api' },
    { runRepoId: 'r-web', fullName: 'acme/web', dir: '/work/repos/acme/web' },
  ];
  // Every plan is sliced (run redesign R8): one slice holding every task and case.
  const S1 = [{ seq: 1, title: 'All', summary: 'Everything.', parent: null }];
  const t = (seq: number, repo: string, dependsOn: number[] = []) => ({
    seq,
    repo,
    title: `T${seq}`,
    spec: `Spec ${seq}`,
    dependsOn,
    slice: 1,
  });

  it('maps the tasks', async () => {
    claude.fake!.replies.push(
      json({
        slices: S1,
        tasks: [t(1, 'acme/api'), t(2, 'acme/web'), t(3, 'acme/web', [2])],
      }),
    );
    const result = await new RealPlanner(opts).plan({ slicing: true, prSize: 'smaller', prd: '# PRD', repos });
    expect(result).toMatchObject({
      kind: 'tasks',
      tasks: [
        {
          engineTaskId: '1',
          runRepoId: 'r-api',
          title: 'T1',
          spec: 'Spec 1',
          dependsOn: [],
        },
        {
          engineTaskId: '2',
          runRepoId: 'r-web',
          title: 'T2',
          spec: 'Spec 2',
          dependsOn: [],
        },
        {
          engineTaskId: '3',
          runRepoId: 'r-web',
          title: 'T3',
          spec: 'Spec 3',
          dependsOn: ['2'],
        },
      ],
      testCases: [],
      slices: [{ seq: 1, title: 'All', parentSeq: null }],
    });
    expect(result.kind === 'tasks' && result.tasks.map((x) => x.sliceSeq)).toEqual([1, 1, 1]);
    expect(prompts()).toHaveLength(1);
  });

  it('runs read-only and shows the model each repo path', async () => {
    claude.fake!.replies.push(json({ slices: S1, tasks: [t(1, 'acme/api')] }));
    await new RealPlanner(opts).plan({ slicing: true, prSize: 'smaller', prd: '# PRD', repos });
    const call = claude.fake!.calls[0]!;
    expect(call.args).toContain('--allowedTools');
    expect(call.args).toContain('--disallowedTools');
    expect(call.args).not.toContain('--dangerously-skip-permissions');
    for (const r of repos) expect(call.args[1]).toContain(`Path: ${r.dir}`);
  });

  it('accepts a 30-task plan as it is', async () => {
    const tasks = Array.from({ length: 30 }, (_, i) =>
      t(i + 1, 'acme/api', i === 0 ? [] : [1]),
    );
    claude.fake!.replies.push(json({ slices: S1, tasks }));
    const result = await new RealPlanner(opts).plan({ slicing: true, prSize: 'smaller', prd: '# PRD', repos });
    expect(result.kind === 'tasks' && result.tasks).toHaveLength(30);
    expect(prompts()).toHaveLength(1);
    expect(
      planProblems({ tasks, testCases: [] }, ['acme/api'], false),
    ).toBeNull();
  });

  it('rejects dependencies across repos', async () => {
    const crossRepo = json({
      slices: S1,
      tasks: [t(1, 'acme/api'), t(2, 'acme/web', [1])],
    });
    claude.fake!.replies.push(crossRepo, crossRepo);
    await expect(
      new RealPlanner(opts).plan({ slicing: true, prSize: 'smaller', prd: '# PRD', repos }),
    ).rejects.toThrow(/dependencies across repos/);
    expect(prompts()[1]).toContain(
      'Task 2 (acme/web) depends on task 1 (acme/api)',
    );
  });

  describe('test cases', () => {
    const tc = (
      id: string,
      repo: string,
      over: Record<string, unknown> = {},
    ) => ({
      id,
      title: `Case ${id}`,
      steps: ['Open /items', 'Add an item'],
      expected: 'The list shows it',
      repo,
      slice: 1,
      ...over,
    });

    it('maps good cases, per repo and joint', async () => {
      claude.fake!.replies.push(
        json({
          slices: S1,
          tasks: [t(1, 'acme/api'), t(2, 'acme/web')],
          testCases: [
            tc('TP-1', 'acme/api'),
            tc('TP-2', 'joint'),
          ],
        }),
      );
      const result = await new RealPlanner(opts).plan({ slicing: true, prSize: 'smaller', prd: '# PRD', repos });
      expect(result.kind === 'tasks' && result.testCases).toEqual([
        {
          id: 'TP-1',
          title: 'Case TP-1',
          steps: ['Open /items', 'Add an item'],
          expected: 'The list shows it',
          runRepoId: 'r-api',
          slice: 1,
        },
        {
          id: 'TP-2',
          title: 'Case TP-2',
          steps: ['Open /items', 'Add an item'],
          expected: 'The list shows it',
          runRepoId: null,
          slice: 1,
        },
      ]);
      expect(prompts()).toHaveLength(1);
      expect(prompts()[0]).toContain('testCases');
    });

    it('feeds a case with an unknown repo back to the planner, and takes the fixed reply', async () => {
      claude.fake!.replies.push(
        json({
          slices: S1,
          tasks: [t(1, 'acme/api')],
          testCases: [tc('TP-1', 'acme/mobile')],
        }),
        json({
          slices: S1,
          tasks: [t(1, 'acme/api')],
          testCases: [tc('TP-1', 'acme/api')],
        }),
      );
      const result = await new RealPlanner(opts).plan({ slicing: true, prSize: 'smaller', prd: '# PRD', repos });
      expect(
        result.kind === 'tasks' && result.testCases?.map((c) => c.runRepoId),
      ).toEqual(['r-api']);
      expect(prompts()[1]).toContain(
        'testCases.0.repo: "acme/mobile" isn\'t one of: acme/api, acme/web, joint',
      );
    });

    it('rejects empty steps, an empty expected result and duplicate ids', () => {
      expect(
        testPlanProblems([tc('TP-1', 'acme/api', { steps: [] })], ['acme/api']),
      ).toContain(
        'testCases.0.steps: must be a non-empty array of non-empty strings',
      );
      expect(
        testPlanProblems(
          [tc('TP-1', 'acme/api', { steps: ['Open it', ''] })],
          ['acme/api'],
        ),
      ).toContain('testCases.0.steps');
      expect(
        testPlanProblems(
          [tc('TP-1', 'acme/api', { expected: '' })],
          ['acme/api'],
        ),
      ).toContain('testCases.0.expected');
      expect(
        testPlanProblems(
          [tc('TP 1', 'acme/api')],
          ['acme/api'],
        ),
      ).toMatch(/id: must match/);
      expect(
        testPlanProblems(
          [tc('TP-1', 'acme/api'), tc('TP-1', 'joint')],
          ['acme/api'],
        ),
      ).toContain('duplicate case id "TP-1"');
      expect(testPlanProblems([], ['acme/api'])).toBeNull();
    });

    it('fails after a second reply with empty steps', async () => {
      const bad = json({
        slices: S1,
        tasks: [t(1, 'acme/api')],
        testCases: [tc('TP-1', 'acme/api', { steps: [] })],
      });
      claude.fake!.replies.push(bad, bad);
      await expect(
        new RealPlanner(opts).plan({ slicing: true, prSize: 'smaller', prd: '# PRD', repos }),
      ).rejects.toThrow(/testCases\.0\.steps/);
    });

    it('doesn’t check the cases of a reply that asks questions', async () => {
      const question = {
        prompt: 'REST or GraphQL?',
        options: [
          { id: 'a', label: 'REST', detail: '', recommended: true },
          { id: 'b', label: 'GraphQL', detail: '', recommended: false },
        ],
      };
      claude.fake!.replies.push(
        json({
          slices: S1,
          tasks: [],
          testCases: [tc('TP-1', 'nowhere')],
          tooVague: { questions: [question] },
        }),
      );
      expect(
        (await new RealPlanner(opts).plan({ slicing: true, prSize: 'smaller', prd: '# PRD', repos })).kind,
      ).toBe('questions');
    });
  });

  it('asks when the PRD is too vague, but not once it has answers', async () => {
    const question = {
      prompt: 'REST or GraphQL?',
      reason: 'The PRD says both.',
      options: [
        { id: 'a', label: 'REST', detail: '', recommended: true },
        { id: 'b', label: 'GraphQL', detail: '', recommended: false },
      ],
      recommendationReason: 'Simpler.',
    };
    claude.fake!.replies.push(
      json({ slices: S1, tasks: [], tooVague: { questions: [question] } }),
    );
    const asked = await new RealPlanner(opts).plan({ slicing: true, prSize: 'smaller', prd: '# PRD', repos });
    expect(asked).toMatchObject({
      kind: 'questions',
      questions: [{ kind: 'clarify', prompt: 'REST or GraphQL?' }],
    });

    claude.fake!.replies.push(
      json({ slices: S1, tasks: [], tooVague: { questions: [question] } }),
      json({ slices: S1, tasks: [t(1, 'acme/api')] }),
    );
    const planned = await new RealPlanner(opts).plan({ slicing: true, prSize: 'smaller',
      prd: '# PRD',
      repos,
      answers: [{ prompt: 'REST or GraphQL?', answer: 'REST' }],
    });
    expect(planned.kind).toBe('tasks');
  });
});

describe('RealArbiter', () => {
  const input = (autonomy: Autonomy): EscalationInput => ({
    escalationId: '0190a000-0000-7000-8000-000000000001',
    engineTaskId: '2',
    category: 'spec',
    reason: 'The spec contradicts the code.',
    evidence: [{ type: 'spec', quote: 'Use REST' }],
    findings: [],
    cases: [],
    autonomy,
    prd: '# PRD',
    task: {
      engineTaskId: '2',
      title: 'Add the endpoint',
      spec: 'Spec 2',
      state: 'escalated',
    },
    tasks: [
      { engineTaskId: '1', title: 'Base', state: 'merged', dependsOn: [] },
      {
        engineTaskId: '2',
        title: 'Add the endpoint',
        state: 'escalated',
        dependsOn: ['1'],
      },
      {
        engineTaskId: '3',
        title: 'Client',
        state: 'not_started',
        dependsOn: ['2'],
      },
      { engineTaskId: '4', title: 'Docs', state: 'not_started', dependsOn: [] },
    ],
  });
  const arbiter = () =>
    new RealArbiter({ ...opts, model: 'claude-opus-5-5', prd: () => '# PRD' });
  const drop = {
    kind: 'decide',
    action: 'drop_tasks',
    summary: 'Drop tasks 2 and 3.',
    reasoning: 'They contradict the code.',
    planChanges: [
      { op: 'remove', engineTaskId: '2' },
      { op: 'remove', engineTaskId: '3' },
    ],
  };
  const cont = {
    kind: 'decide',
    action: 'continue_as_planned',
    summary: 'Continue.',
    reasoning: 'The spec wins.',
    guidance: 'Keep to the spec.',
    planChanges: [],
  };

  it('puts the autonomy table, the escalation and the run’s autonomy in the prompt, with the arbiter model', async () => {
    claude.fake!.replies.push(json(cont));
    await arbiter().review(input('ask'));
    const call = claude.fake!.calls[0]!;
    expect(call.args).toEqual(
      expect.arrayContaining(['--model', 'claude-opus-5-5']),
    );
    expect(call.args).not.toContain('--dangerously-skip-permissions');
    const p = call.args[1]!;
    expect(p).toContain(
      '| **Decide** | Everything except abandoning the whole run.',
    );
    expect(p).toContain("This run's autonomy: **ask**");
    expect(p).toContain('The spec contradicts the code.');
    expect(p).toContain('> Use REST');
  });

  it('under ask, turns a drop_tasks decision into a question recommending it', async () => {
    claude.fake!.replies.push(json(drop));
    const a = arbiter();
    const verdict = await a.review(input('ask'));
    expect(verdict.kind).toBe('ask');
    if (verdict.kind !== 'ask') return;
    const recommended = verdict.question.options.filter((o) => o.recommended);
    expect(recommended).toEqual([
      expect.objectContaining({
        id: HELD_BACK_OPTIONS.proposal,
        detail: 'Drop tasks 2 and 3.',
      }),
    ]);
    expect(verdict.question.options.length).toBeGreaterThanOrEqual(2);
    const decision = await a.resolveAnswer(input('ask'), {
      optionId: HELD_BACK_OPTIONS.proposal,
    });
    expect(decision).toMatchObject({
      action: 'drop_tasks',
      planChanges: drop.planChanges,
    });
  });

  it('under ask, never decides', async () => {
    claude.fake!.replies.push(json(cont));
    const verdict = await arbiter().review(input('ask'));
    expect(verdict.kind).toBe('ask');
    if (verdict.kind === 'ask') {
      expect(
        verdict.question.options.filter((o) => o.recommended).map((o) => o.id),
      ).toEqual([HELD_BACK_OPTIONS.proposal]);
    }
  });

  it('under decide, decides anything but abandoning the run', async () => {
    claude.fake!.replies.push(json(drop));
    expect(await arbiter().review(input('decide'))).toMatchObject({
      kind: 'decide',
      action: 'drop_tasks',
    });
    claude.fake!.replies.push(
      json({ ...cont, action: 'abandon_run', summary: 'Stop the run.' }),
    );
    const verdict = await arbiter().review(input('decide'));
    expect(verdict.kind).toBe('ask');
    if (verdict.kind === 'ask')
      expect(verdict.question.options.map((o) => o.id)).not.toContain(
        HELD_BACK_OPTIONS.proposal,
      );
    // Dropping every task that isn't merged abandons the run too.
    claude.fake!.replies.push(
      json({
        ...drop,
        planChanges: ['2', '3', '4'].map((engineTaskId) => ({
          op: 'remove',
          engineTaskId,
        })),
      }),
    );
    expect((await arbiter().review(input('decide'))).kind).toBe('ask');
  });

  it('keeps Claude’s own question, and turns the answer into a decision with Claude', async () => {
    const question = {
      prompt: 'REST or GraphQL?',
      reason: 'They disagree.',
      options: [
        {
          id: 'rest',
          label: 'REST',
          detail: 'As the spec says',
          recommended: true,
        },
        {
          id: 'gql',
          label: 'GraphQL',
          detail: 'As the code does',
          recommended: false,
        },
      ],
      recommendationReason: 'The PRD is explicit.',
    };
    claude.fake!.replies.push(
      json({ kind: 'ask', question }),
      json({
        action: 'continue_as_planned',
        summary: 'REST.',
        reasoning: 'You chose REST.',
      }),
    );
    const a = arbiter();
    expect(await a.review(input('ask'))).toMatchObject({
      kind: 'ask',
      question: { prompt: 'REST or GraphQL?' },
    });
    expect(
      await a.resolveAnswer(input('ask'), { optionId: 'rest' }),
    ).toEqual({
      action: 'continue_as_planned',
      summary: 'REST.',
      reasoning: 'You chose REST.',
      planChanges: [],
    });
    expect(prompts()[1]).toContain('REST: As the spec says');
  });

  it('retries invalid JSON once, then reports it', async () => {
    claude.fake!.replies.push('{"kind": "decide"', 'still not it');
    await expect(arbiter().review(input('ask'))).rejects.toThrow(
      /arbiter agent's reply was invalid twice/,
    );
    expect(claude.fake!.calls).toHaveLength(2);
  });

  const tester = (autonomy: Autonomy): EscalationInput => ({
    ...input(autonomy),
    engineTaskId: '@tester',
    findings: ['plan-T1'],
    cases: ['T1'],
    task: { engineTaskId: '@tester', title: 'Live tester', spec: '', state: 'escalated' },
  });
  const waive = {
    kind: 'decide',
    action: 'waive_cases',
    summary: 'Accept T1 as it works now.',
    reasoning: 'T1 asks for behaviour the spec doesn’t describe.',
    guidance: 'Accepted as it works now.',
    planChanges: [],
  };

  it('returns waive_cases on a review step with findings, under decide and under ask', async () => {
    for (const autonomy of ['decide', 'ask'] as const) {
      claude.fake!.replies.push(json(waive));
      expect(await arbiter().review(tester(autonomy))).toEqual({
        kind: 'decide',
        action: 'waive_cases',
        summary: waive.summary,
        reasoning: waive.reasoning,
        guidance: waive.guidance,
        planChanges: [],
      });
    }
    expect(claude.fake!.calls).toHaveLength(2);
  });

  it('puts the findings, the cases and the review escalation in the prompts', async () => {
    claude.fake!.replies.push(json(waive), json({ ...waive, kind: undefined }));
    const a = arbiter();
    await a.review({ ...tester('ask'), engineTaskId: '@review', reviewEscalation: 2 });
    await a.resolveAnswer(tester('ask'), { text: 'Accept it.' });
    const [review, answer] = prompts();
    expect(review).toContain('- Findings: plan-T1');
    expect(review).toContain('- Test cases: T1');
    expect(review).toContain('- Review escalation: 2');
    expect(review).toContain('## Review steps');
    expect(answer).toContain('- Findings: plan-T1');
    expect(answer).toContain('- Test cases: T1');
    // A task escalation has none.
    claude.fake!.replies.push(json(cont));
    await arbiter().review(input('decide'));
    expect(prompts()[2]).toContain('- Findings: (none)');
    expect(prompts()[2]).toContain('- Review escalation: (none)');
    expect(prompts()[2]).not.toMatch(/\{\{\w+\}\}/);
  });

  it('treats waive_cases on a task escalation as an invalid reply', async () => {
    claude.fake!.replies.push(json(waive), json(waive));
    await expect(arbiter().review(input('decide'))).rejects.toThrow(
      /invalid twice: waive_cases is valid only on a review step/,
    );
    expect(claude.fake!.calls).toHaveLength(2);
    expect(prompts()[1]).toContain('Your previous reply was rejected: waive_cases');
  });

  it('treats a waive_cases answer on a task escalation as an invalid reply', async () => {
    const answer = { action: 'waive_cases', summary: 'Waive.', reasoning: 'r' };
    claude.fake!.replies.push(json(answer), json(answer));
    await expect(
      arbiter().resolveAnswer(input('ask'), { text: 'Accept it.' }),
    ).rejects.toThrow(/invalid twice: waive_cases is valid only on a review step/);
    // A valid reply on the retry is used.
    claude.fake!.replies.push(json(answer), json({ ...answer, action: 'continue_as_planned' }));
    expect(
      await arbiter().resolveAnswer(input('ask'), { text: 'Accept it.' }),
    ).toMatchObject({ action: 'continue_as_planned' });
  });

  const stepAsk = (options: object[]) => ({
    kind: 'ask',
    question: {
      prompt: 'Setup fails on the fake API’s reply. Which way?',
      reason: 'The cases never ran.',
      options,
      recommendationReason: 'Nothing in this PR can fix the fake.',
    },
  });

  it('sends a review step question whose options don’t fit the step back to the model', async () => {
    const bad = stepAsk([
      { id: 'a', label: 'Fix', detail: 'Fix it.', recommended: true },
      { id: 'b', label: 'Accept', detail: 'Accept it.', recommended: false },
    ]);
    const good = stepAsk([
      { id: 'continue_as_planned:fake-api', label: 'Fix the fake', detail: 'Make it reply JSON.', recommended: false },
      { id: 'waive_cases', label: 'Accept', detail: 'Waived.', recommended: false },
      { id: 'stop_review', label: 'Stop', detail: 'Draft PR.', recommended: true },
    ]);
    claude.fake!.replies.push(json(bad), json(good));
    const verdict = await arbiter().review({
      ...tester('ask'),
      engineTaskId: '@review',
      reviewEscalation: 1,
    });
    expect(prompts()[1]).toMatch(/rejected: this review step's question: option id "a" must be continue_as_planned/);
    expect(verdict).toMatchObject({ kind: 'ask', question: { prompt: good.question.prompt } });
  });

  it('puts the engine’s questions and its report in the prompt', async () => {
    claude.fake!.replies.push(json(waive));
    await arbiter().review({
      ...tester('decide'),
      engineQuestions: ['Waive, fix or stop? (Waive / Fix with guidance / Stop)'],
      evidence: [{ type: 'note', text: 'Last fixer summary: no code change.' }],
    });
    expect(prompts()[0]).toContain('- Waive, fix or stop? (Waive / Fix with guidance / Stop)');
    expect(prompts()[0]).toContain('What the engine reported:\nLast fixer summary: no code change.');
  });

  it('under ask, holds back a review step’s fix pass as a question with the step’s actions; choosing it applies the proposal', async () => {
    claude.fake!.replies.push(json(cont));
    const a = arbiter();
    const review = { ...tester('ask'), engineTaskId: '@review', reviewEscalation: 1 as const };
    const verdict = await a.review(review);
    expect(verdict.kind).toBe('ask');
    if (verdict.kind !== 'ask') return;
    expect(verdict.question.options.map((o) => [o.id, o.recommended])).toEqual([
      ['continue_as_planned', true],
      ['waive_cases', false],
      ['stop_review', false],
    ]);
    expect(
      await a.resolveAnswer(review, { optionId: 'continue_as_planned', text: 'Mind the cents.' }),
    ).toEqual({
      action: 'continue_as_planned',
      summary: cont.summary,
      reasoning: cont.reasoning,
      guidance: 'Keep to the spec.\n\nMind the cents.',
      planChanges: [],
    });
    expect(claude.fake!.calls).toHaveLength(1);
  });

  it('assumes one of the question’s options', async () => {
    claude.fake!.replies.push(
      json({ optionId: 'z', summary: 's', reasoning: 'r' }),
      json({ optionId: 'b', summary: 'Assumed B', reasoning: 'r' }),
    );
    const assumption = await arbiter().assume({
      kind: 'clarify',
      prompt: 'Which?',
      reason: '',
      evidence: null,
      options: [
        { id: 'a', label: 'A', detail: '', recommended: true },
        { id: 'b', label: 'B', detail: '', recommended: false },
      ],
      recommendationReason: '',
    });
    expect(assumption).toEqual({
      optionId: 'b',
      summary: 'Assumed B',
      reasoning: 'r',
    });
  });
});

describe('RealDemoAgent', () => {
  const SECRET = 'pw-Very-Secret-123';
  const input: DemoInput = {
    prd: '# API keys\n\nUsers can add API keys from Settings.',
    tasks: [
      { seq: 1, title: 'Add the keys table', summary: 'A migration.' },
      { seq: 2, title: 'Add the Settings page', summary: 'The UI.' },
    ],
    repos: [
      {
        runRepoId: 'r-web',
        fullName: 'acme/web',
        dir: '/work/repos/acme/web',
        changedFiles: [
          { path: 'src/pages/Settings.tsx', added: 40, deleted: 2 },
          { path: 'migrations/0002_api_keys.sql', added: 12, deleted: 0 },
        ],
        setup: {
          runtime: { node: '22' },
          install: ['npm ci'],
          build: [],
          lint: [],
          test: ['npm test'],
          env: {},
          secrets: ['DEMO_PASSWORD'],
        },
        secrets: { DEMO_PASSWORD: SECRET },
        allowedHosts: ['api.stripe.com'],
      },
    ],
  };
  const manifest = {
    plan: 'Show the Settings page.',
    videos: [{ title: 'Add a key', file: 'videos/flow-1.webm' }],
    api: [],
    cli: [{ title: 'Migrate', command: 'npm run migrate', output: 'ok' }],
    mocked: [],
    problems: [],
  };
  const record = (
    signal = new AbortController().signal,
    workDir = '/work/.demo',
  ) =>
    new RealDemoAgent(opts).record(input, {
      workDir,
      signal,
      spawn: () => {
        throw new Error('unused');
      },
    });

  it('returns the manifest, with the prompt holding the PRD, tasks and changed files but no secret value', async () => {
    claude.fake!.replies.push(json(manifest));
    await expect(record()).resolves.toEqual(manifest);
    const call = claude.fake!.calls[0]!;
    expect(call.opts.cwd).toBe('/work/.demo');
    expect(call.opts.detached).toBe(true);
    expect(call.args).toContain('--dangerously-skip-permissions');
    const p = prompts()[0]!;
    expect(p).toContain('Users can add API keys from Settings.');
    expect(p).toContain('Add the keys table');
    expect(p).toContain('Add the Settings page');
    expect(p).toContain('src/pages/Settings.tsx');
    expect(p).toContain('migrations/0002_api_keys.sql');
    expect(p).toContain('`api.stripe.com`');
    expect(p).toContain('`DEMO_PASSWORD`');
    expect(p).not.toContain(SECRET);
    // The secret is in the environment instead.
    expect(call.opts.env?.DEMO_PASSWORD).toBe(SECRET);
  });

  it('maps a skip reply to its reason', async () => {
    claude.fake!.replies.push(
      json({
        skip: 'app_not_started',
        detail: '`npm run dev` exited: port 3000 in use',
      }),
    );
    await expect(record()).rejects.toMatchObject({
      reason: 'app_not_started',
      detail: '`npm run dev` exited: port 3000 in use',
    });
    claude.fake!.replies.push(
      json({ skip: 'nothing_to_show', detail: 'Only docs changed.' }),
    );
    await expect(record()).rejects.toMatchObject({ reason: 'nothing_to_show' });
  });

  it('maps an invalid reply or a process error to agent_failed, without secret values', async () => {
    claude.fake!.replies.push('I could not do it.', json({ plan: 'p' }));
    const err = await record().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DemoAgentError);
    expect((err as DemoAgentError).reason).toBe('agent_failed');

    claude.fake!.replies.push({
      raw: '',
      code: 1,
      stderr: `crashed with ${SECRET}`,
    });
    const err2 = await record().catch((e: unknown) => e);
    expect(err2).toMatchObject({ reason: 'agent_failed' });
    expect((err2 as DemoAgentError).detail).not.toContain(SECRET);
  });

  it('kills the Claude process and what it started when aborted', async () => {
    const real =
      await vi.importActual<typeof import('node:child_process')>(
        'node:child_process',
      );
    const dir = mkdtempSync(join(tmpdir(), 'demo-abort-'));
    const pidFile = join(dir, 'pids');
    const script = [
      "const { spawn } = require('node:child_process');",
      "const c = spawn('sleep', ['600'], { stdio: 'ignore' });",
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, process.pid + ' ' + c.pid);`,
      'setInterval(() => {}, 1000);',
    ].join('\n');
    claude.fake!.replies.push({
      run: (o) =>
        real.spawn(process.execPath, ['-e', script], {
          ...o,
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
    });
    const alive = (pid: number) => {
      try {
        return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
      } catch {
        return false;
      }
    };
    const controller = new AbortController();
    const done = record(controller.signal, dir).catch((e: unknown) => e);
    try {
      await vi.waitFor(
        () =>
          expect(
            existsSync(pidFile) && readFileSync(pidFile, 'utf8').includes(' '),
          ).toBe(true),
        { timeout: 5000 },
      );
      const pids = readFileSync(pidFile, 'utf8').split(' ').map(Number);
      expect(pids.every(alive)).toBe(true);
      controller.abort();
      expect(await done).toMatchObject({ reason: 'agent_failed' });
      await vi.waitFor(() => expect(pids.filter(alive)).toEqual([]), {
        timeout: 5000,
      });
    } finally {
      controller.abort();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('createAgents', () => {
  const env = {
    GX_RUN_ID: 'run_1',
    GX_GENERATION: 1,
    GX_RUN_TOKEN: 't',
    GX_API_URL: 'http://x',
    GX_WORKDIR: '/w',
    GX_GIT_URL: 'http://g',
  };
  it('uses the fakes with ENGINE=fake and the real agents with ENGINE=real', () => {
    expect(
      createAgents({ ...env, ENGINE: 'fake' }).arbiter.constructor.name,
    ).toBe('FakeArbiter');
    const real = createAgents({ ...env, ENGINE: 'real' }, null, {
      workdir: '/w',
      config: () => ({ strongModel: 'claude-opus-5-5', prd: '' }),
      secrets: () => [],
    });
    expect(
      [real.setup, real.planner, real.arbiter, real.demoAgent].map(
        (a) => a.constructor.name,
      ),
    ).toEqual([
      'RealSetupAgent',
      'RealPlanner',
      'RealArbiter',
      'RealDemoAgent',
    ]);
  });

  /** Runs every real agent once (each fails without a reply, after spawning its CLI). */
  async function runEveryAgent(real: Agents, dir: string) {
    const repo = join(dir, 'repos', 'acme', 'api');
    const demo = join(dir, '.demo');
    mkdirSync(repo, { recursive: true });
    mkdirSync(demo, { recursive: true });
    await real.setup.detect(repo).catch(() => {});
    await real.planner
      .plan({ slicing: true, prSize: 'smaller',
        prd: '# PRD',
        repos: [{ runRepoId: 'r', fullName: 'acme/api', dir: repo }],
      })
      .catch(() => {});
    await real.arbiter
      .review({
        escalationId: 'e1',
        engineTaskId: '1',
        category: 'spec',
        reason: 'r',
        evidence: [],
        autonomy: 'ask',
        prd: '# PRD',
        task: { engineTaskId: '1', title: 'T', spec: 's', state: 'escalated' },
        tasks: [],
      } as unknown as EscalationInput)
      .catch(() => {});
    await real.demoAgent
      .record({ prd: '# PRD', tasks: [], repos: [] } as unknown as DemoInput, {
        workDir: demo,
        signal: new AbortController().signal,
        spawn: () => {
          throw new Error('unused');
        },
      } as never)
      .catch(() => {});
    return { demo };
  }

  describe('on a Claude run', () => {
    let codex: FakeCodex;
    let t: ReturnType<typeof tempDir>;
    beforeEach(() => {
      codex = fakeCodex();
      codex.install();
      t = tempDir();
    });
    afterEach(() => {
      codex.cleanup();
      t.cleanup();
    });

    it('runs every real agent on claude with the run’s strong model, and never codex', async () => {
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const real = createAgents({ ...env, ENGINE: 'real' }, null, {
        workdir: t.dir,
        config: () => ({
          provider: 'claude',
          strongModel: 'claude-fable-5-2',
          prd: '# PRD',
        }),
        secrets: () => [],
      });
      const { demo } = await runEveryAgent(real, t.dir);
      const calls = claude.fake!.calls;
      expect(calls.length).toBeGreaterThanOrEqual(4);
      expect(calls.map((c) => c.opts.cwd)).toContain(demo);
      for (const c of calls) {
        expect(c.file).toBe('claude');
        expect(c.args[c.args.indexOf('--model') + 1]).toBe('claude-fable-5-2');
        expect(Object.keys(c.opts.env ?? {}).filter((k) => k.startsWith('OPENAI_'))).toEqual([]);
      }
      expect(codex.calls()).toEqual([]);
      vi.restoreAllMocks();
    });

    it('defaults to claude without a provider', async () => {
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const real = createAgents({ ...env, ENGINE: 'real' }, null, {
        workdir: t.dir,
        config: () => ({ strongModel: 'claude-fable-5-2', prd: '# PRD' }),
        secrets: () => [],
      });
      await real.setup.detect(t.dir).catch(() => {});
      expect(claude.fake!.calls.map((c) => c.file)).toEqual(['claude']);
      vi.restoreAllMocks();
    });

    it('runs no codex login', async () => {
      const { ctx } = testContext({ workdir: t.dir, repos: [] });
      ctx.env = { ...ctx.env, ENGINE: 'real' };
      const target: NodeJS.ProcessEnv = {};
      await prepareCodexApiKey(ctx, target);
      expect(target).toEqual({});
      expect(codex.calls()).toEqual([]);
    });
  });

  describe('on a Codex run', () => {
    let codex: FakeCodex;
    let t: ReturnType<typeof tempDir>;
    beforeEach(() => {
      codex = fakeCodex();
      codex.install();
      t = tempDir();
    });
    afterEach(() => {
      codex.cleanup();
      t.cleanup();
    });

    it('runs every real agent on codex exec with the run’s strong model, and never claude', async () => {
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const real = createAgents({ ...env, ENGINE: 'real' }, null, {
        workdir: t.dir,
        config: () => ({
          provider: 'codex',
          strongModel: 'gpt-5.5',
          prd: '# PRD',
        }),
        secrets: () => [],
      });
      const { demo } = await runEveryAgent(real, t.dir);
      const calls = codex.execCalls();
      expect(calls.length).toBeGreaterThanOrEqual(4);
      expect(calls.map((c) => c.cwd)).toContain(demo);
      for (const c of calls) {
        expect(c.argv[0]).toBe('exec');
        expect(c.argv[c.argv.indexOf('--model') + 1]).toBe('gpt-5.5');
        expect(Object.keys(c.env).filter((k) => k.startsWith('ANTHROPIC_'))).toEqual([]);
      }
      expect(claude.fake!.calls).toEqual([]);
      vi.restoreAllMocks();
    });

    it('in API key mode, points Codex at the gateway and runs codex login --with-api-key with the agents’ token, never the run token', async () => {
      const { ctx } = testContext({
        workdir: t.dir,
        repos: [],
        token: 'gxr_codex_run_token',
      });
      ctx.env = {
        ...ctx.env,
        ENGINE: 'real',
        GX_AGENT_HOME: t.dir,
        GX_AGENT_TOKEN: 'gxa_codex_agent_token',
      };
      ctx.config = {
        ...ctx.config,
        provider: 'codex',
        strongModel: 'gpt-5.5',
        lightModel: 'gpt-5.5-mini',
        gateway: { ...ctx.config.gateway, openaiBaseUrl: 'https://egress.test/openai' },
      };
      const target: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        ANTHROPIC_API_KEY: 'stale',
      };
      await prepareCodexApiKey(ctx, target);
      expect(target).toMatchObject({
        OPENAI_BASE_URL: 'https://egress.test/openai',
        OPENAI_API_KEY: 'gxa_codex_agent_token',
      });
      const logins = codex.loginCalls();
      expect(logins).toHaveLength(1);
      expect(logins[0]!.argv).toEqual(['login', '--with-api-key']);
      expect(logins[0]!.stdin.trim()).toBe('gxa_codex_agent_token');
      expect(JSON.stringify(logins[0])).not.toContain('gxr_codex_run_token');
      expect(logins[0]!.env).toMatchObject({
        HOME: t.dir,
        OPENAI_BASE_URL: 'https://egress.test/openai',
        OPENAI_API_KEY: 'gxa_codex_agent_token',
      });
      expect(logins[0]!.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(claude.fake!.calls).toEqual([]);

      // A failed login fails the run, naming Codex.
      codex.login({ exit: 1, stderr: 'unauthorized' });
      await expect(prepareCodexApiKey(ctx, target)).rejects.toThrow(
        /Codex couldn’t sign in/,
      );
    });

    it('runs no login in subscription mode', async () => {
      const { ctx } = testContext({ workdir: t.dir, repos: [] });
      ctx.env = { ...ctx.env, ENGINE: 'real' };
      ctx.config = { ...ctx.config, provider: 'codex', accessMode: 'subscription' };
      await prepareCodexApiKey(ctx, {});
      expect(codex.calls()).toEqual([]);
    });
  });
});
