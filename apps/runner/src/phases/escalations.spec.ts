import type {
  PlannedTask,
  RunnerEvent,
  TaskState,
} from '@graph-execution-cloud/contracts';
import { FakeArbiter } from '../agents/fake-arbiter.js';
import type {
  Arbiter,
  ArbiterVerdict,
  EscalationInput,
} from '../agents/types.js';
import { isOrderFix } from '../agents/order-fix.js';
import type { Resolution } from '../engine/types.js';
import type { AnswerRoute } from '../questions.js';
import { repoConfig } from '../test/helpers.js';
import {
  createEscalationHandler,
  LEAVE_FINDINGS_GUIDANCE,
  type EscalationEvent,
} from './escalations.js';

const SECRET = 'sk_test_escalation_secret_42';
const ESC = '0190a3b4-0000-7000-8000-0000000000e1';

beforeEach(() => {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => vi.restoreAllMocks());

type Task = PlannedTask & { state: TaskState };

/** A chain 1 → 2 → 3 (3 depends on 2, 2 on 1), with task 1 merged and 2 escalated. */
function chain(): Map<string, Task> {
  const repo = repoConfig();
  const t = (id: string, state: TaskState, dependsOn: string[]): Task => ({
    engineTaskId: id,
    runRepoId: repo.runRepoId,
    title: `Task ${id}`,
    spec: `Spec ${id}`,
    dependsOn,
    state,
  });
  return new Map([
    ['1', t('1', 'merged', [])],
    ['2', t('2', 'escalated', ['1'])],
    ['3', t('3', 'not_started', ['2'])],
  ]);
}

function setup(opts: {
  autonomy: 'ask' | 'decide';
  arbiter?: Arbiter;
  tasks?: Map<string, Task>;
  addableRepos?: (engineTaskId: string) => ReadonlySet<string> | null;
  /** The pending escalations, shared between handlers to stand for a resume. */
  pending?: Map<string, EscalationInput>;
}) {
  const events: RunnerEvent[] = [];
  const resolved: { escalationId: string; r: Resolution }[] = [];
  const routes = new Map<string, AnswerRoute>();
  const tasks = opts.tasks ?? chain();
  const pending = opts.pending ?? new Map<string, EscalationInput>();
  const handler = createEscalationHandler({
    api: { emit: (e) => void events.push(e), flush: async () => {} },
    engine: {
      resolve: async (escalationId, r) =>
        void resolved.push({ escalationId, r }),
    },
    arbiter: opts.arbiter ?? new FakeArbiter(),
    config: {
      autonomy: opts.autonomy,
      prd: '# PRD',
      repos: [repoConfig({ secrets: { K: SECRET } })],
    },
    tasks,
    repoDir: (fullName) => `/work/repos/${fullName}`,
    routeAnswer: (id, route) => void routes.set(id, route),
    pending,
    ...(opts.addableRepos ? { addableRepos: opts.addableRepos } : {}),
  });
  return { handler, events, resolved, routes, tasks, pending };
}

const escalation = (category: 'plan' | 'spec' | 'code'): EscalationEvent => ({
  type: 'escalation',
  escalationId: ESC,
  engineTaskId: '2',
  category,
  source: 'agent',
  findings: [],
  cases: [],
  reason: `The key ${SECRET} doesn't work.`,
  evidence: [
    { type: 'spec', quote: `Use ${SECRET}.` },
    {
      type: 'code',
      path: 'src/pay.ts',
      lines: '1-1',
      snippet: [{ n: 1, code: `const k = '${SECRET}';` }],
    },
  ],
});

const ofType = <T extends RunnerEvent['type']>(
  events: RunnerEvent[],
  type: T,
) =>
  events.filter((e): e is Extract<RunnerEvent, { type: T }> => e.type === type);

describe('escalation handler', () => {
  it('under decide, the arbiter decides a code escalation and the engine continues', async () => {
    const { handler, events, resolved } = setup({ autonomy: 'decide' });
    await handler.onEscalation(escalation('code'));
    expect(events.map((e) => e.type)).toEqual([
      'escalation_opened',
      'decision_made',
    ]);
    const [opened] = ofType(events, 'escalation_opened');
    expect(opened).toMatchObject({
      escalationId: ESC,
      engineTaskId: '2',
      category: 'code',
      reason: "The key •••• doesn't work.",
    });
    expect(JSON.stringify(opened)).not.toContain(SECRET);
    expect(ofType(events, 'decision_made')[0]).toMatchObject({
      decidedBy: 'arbiter',
      escalationId: ESC,
      questionId: null,
      action: 'continue_as_planned',
      planChanges: [],
    });
    expect(resolved).toEqual([
      {
        escalationId: ESC,
        r: { kind: 'continue', guidance: 'Keep to the spec as written.' },
      },
    ]);
  });

  it('under ask, it opens a question blocking the escalated task and its dependents', async () => {
    const { handler, events, resolved, routes, pending } = setup({
      autonomy: 'ask',
    });
    await handler.onEscalation(escalation('code'));
    expect(resolved).toEqual([]);
    const [q] = ofType(events, 'question_opened');
    expect(q).toMatchObject({
      kind: 'escalation',
      escalationId: ESC,
      parentQuestionId: null,
      blocksEngineTaskIds: ['2', '3'],
    });
    expect(q!.options).toHaveLength(3);
    expect(q!.options.filter((o) => o.recommended)).toHaveLength(1);
    expect(JSON.stringify(q)).not.toContain(SECRET);
    expect([...routes.keys()]).toEqual([q!.questionId]);
    expect(pending.has(q!.questionId)).toBe(true);

    // The user answers `a`: the engine continues, then the decision and the resolution are reported.
    await routes.get(q!.questionId)!({
      questionId: q!.questionId,
      optionId: 'a',
      text: null,
      expired: false,
    });
    expect(resolved).toEqual([
      { escalationId: ESC, r: { kind: 'continue', guidance: '' } },
    ]);
    expect(events.slice(-2)).toEqual([
      expect.objectContaining({
        type: 'decision_made',
        decidedBy: 'user',
        questionId: q!.questionId,
        escalationId: ESC,
        action: 'continue_as_planned',
      }),
      { type: 'escalation_resolved', escalationId: ESC, outcome: 'resolved' },
    ]);
    expect(pending.size).toBe(0);
  });

  it('a dropping answer drops the tasks and resolves the escalation as dropped', async () => {
    const { handler, events, resolved, routes } = setup({ autonomy: 'ask' });
    await handler.onEscalation(escalation('spec'));
    const [q] = ofType(events, 'question_opened');
    await routes.get(q!.questionId)!({
      questionId: q!.questionId,
      optionId: 'c',
      text: null,
      expired: false,
    });
    expect(resolved).toEqual([
      { escalationId: ESC, r: { kind: 'drop', engineTaskIds: ['2', '3'] } },
    ]);
    expect(ofType(events, 'decision_made')[0]).toMatchObject({
      action: 'drop_tasks',
      planChanges: [
        { op: 'remove', engineTaskId: '2' },
        { op: 'remove', engineTaskId: '3' },
      ],
    });
    expect(ofType(events, 'escalation_resolved')).toEqual([
      { type: 'escalation_resolved', escalationId: ESC, outcome: 'dropped' },
    ]);
  });

  it('an expired question applies the recommended option and drops nothing; the server records the decision', async () => {
    const { handler, events, resolved, routes } = setup({ autonomy: 'ask' });
    await handler.onEscalation(escalation('spec'));
    const [q] = ofType(events, 'question_opened');
    await routes.get(q!.questionId)!({
      questionId: q!.questionId,
      optionId: 'a',
      text: null,
      expired: false,
      byExpiry: true,
    });
    expect(resolved).toEqual([
      { escalationId: ESC, r: { kind: 'continue', guidance: '' } },
    ]);
    expect(ofType(events, 'decision_made')).toEqual([]);
    expect(ofType(events, 'escalation_resolved')[0]?.outcome).toBe('resolved');
  });

  it('arbiterInvalid 2: the question is built without AI, goes to the user under decide, and continue_as_planned resumes the task', async () => {
    const { handler, events, resolved, routes } = setup({
      autonomy: 'decide',
      arbiter: new FakeArbiter({ taskSeconds: 1, arbiterInvalid: 2 }),
    });
    await handler.onEscalation(escalation('spec'));
    expect(
      ofType(events, 'error').map((e) => e.step),
    ).toEqual([`agent_invalid:arbiter:${ESC}`, `agent_invalid:arbiter:${ESC}`]);
    const [q] = ofType(events, 'question_opened');
    expect(q!.options.map((o) => [o.id, o.label, o.recommended])).toEqual([
      ['continue_as_planned', 'Continue as planned', true],
      ['drop_task', 'Drop this task', false],
    ]);
    expect(resolved).toEqual([]);
    await routes.get(q!.questionId)!({
      questionId: q!.questionId,
      optionId: 'continue_as_planned',
      text: null,
      expired: false,
    });
    expect(resolved).toEqual([
      { escalationId: ESC, r: { kind: 'continue', guidance: '' } },
    ]);
    expect(ofType(events, 'decision_made')[0]).toMatchObject({
      decidedBy: 'user',
      action: 'continue_as_planned',
    });
  });

  it('arbiterInvalid 1: the second try works and decides alone', async () => {
    const { handler, events, resolved } = setup({
      autonomy: 'decide',
      arbiter: new FakeArbiter({ taskSeconds: 1, arbiterInvalid: 1 }),
    });
    await handler.onEscalation(escalation('spec'));
    expect(ofType(events, 'error')).toHaveLength(1);
    expect(ofType(events, 'question_opened')).toEqual([]);
    expect(resolved).toHaveLength(1);
  });

  it('an arbiter that throws twice falls back to the no-AI question; drop_task drops the task and its dependents', async () => {
    const arbiter: Arbiter = {
      review: async () => {
        throw new Error('boom');
      },
      resolveAnswer: async () => {
        throw new Error('not used');
      },
      assume: async () => {
        throw new Error('not used');
      },
    };
    const { handler, events, resolved, routes } = setup({
      autonomy: 'decide',
      arbiter,
    });
    await handler.onEscalation(escalation('code'));
    const [q] = ofType(events, 'question_opened');
    await routes.get(q!.questionId)!({
      questionId: q!.questionId,
      optionId: 'drop_task',
      text: null,
      expired: false,
    });
    expect(resolved).toEqual([
      { escalationId: ESC, r: { kind: 'drop', engineTaskIds: ['2', '3'] } },
    ]);
  });

  it('emits decision_made only after the engine resolved', async () => {
    const { handler, events } = setup({ autonomy: 'decide' });
    const failing = createEscalationHandler({
      api: { emit: (e) => void events.push(e), flush: async () => {} },
      engine: {
        resolve: async () => {
          throw new Error('engine down');
        },
      },
      arbiter: new FakeArbiter(),
      config: { autonomy: 'decide', prd: '# PRD', repos: [repoConfig()] },
      tasks: chain(),
      repoDir: () => '/x',
      routeAnswer: () => {},
    });
    // A refused resolution is logged and the escalation is asked again, without AI.
    await failing.onEscalation(escalation('code'));
    expect(ofType(events, 'decision_made')).toEqual([]);
    expect(ofType(events, 'question_opened')).toHaveLength(1);
    void handler;
  });

  it('an overstepping adjust_plan with a remove under balanced becomes a question', async () => {
    const decide: ArbiterVerdict = {
      kind: 'decide',
      action: 'adjust_plan',
      summary: 'Drop task 3.',
      reasoning: 'It is not needed.',
      planChanges: [{ op: 'remove', engineTaskId: '3' }],
    };
    const arbiter: Arbiter = {
      review: vi.fn(async () => decide),
      resolveAnswer: vi.fn(async () => ({
        action: 'continue_as_planned' as const,
        summary: 's',
        reasoning: 'r',
        planChanges: [],
      })),
      assume: vi.fn(async () => {
        throw new Error('not used');
      }),
    };
    const { handler, events, resolved, routes } = setup({
      autonomy: 'ask',
      arbiter,
    });
    await handler.onEscalation(escalation('plan'));
    expect(ofType(events, 'decision_made')).toEqual([]);
    expect(resolved).toEqual([]);
    const [q] = ofType(events, 'question_opened');
    expect(q).toMatchObject({
      kind: 'escalation',
      blocksEngineTaskIds: ['2', '3'],
    });
    expect(q!.options.find((o) => o.id === 'b')).toMatchObject({
      detail: 'Drop task 3.',
    });

    // Choosing the proposal applies it as the user's decision.
    await routes.get(q!.questionId)!({
      questionId: q!.questionId,
      optionId: 'b',
      text: null,
      expired: false,
    });
    expect(resolved).toEqual([
      {
        escalationId: ESC,
        r: {
          kind: 'change',
          planChanges: [{ op: 'remove', task: { engineTaskId: '3' } }],
        },
      },
    ]);
    expect(ofType(events, 'decision_made')[0]).toMatchObject({
      decidedBy: 'user',
      action: 'adjust_plan',
    });
  });

  it('applies an allowed adjust_plan to the engine with the repo folder of added tasks', async () => {
    const arbiter: Arbiter = {
      review: async () => ({
        kind: 'decide',
        action: 'adjust_plan',
        summary: 'Split task 3.',
        reasoning: 'Smaller steps.',
        planChanges: [
          { op: 'edit', engineTaskId: '3', title: 'Receipts (part 1)' },
          {
            op: 'add',
            engineTaskId: '3b',
            title: 'Receipts (part 2)',
            spec: 'More',
            repo: 'acme/api',
            dependsOn: ['3'],
          },
        ],
      }),
      resolveAnswer: async () => {
        throw new Error('not asked');
      },
      assume: async () => {
        throw new Error('not used');
      },
    };
    const { handler, resolved, tasks } = setup({
      autonomy: 'decide',
      arbiter,
    });
    await handler.onEscalation(escalation('plan'));
    expect(resolved[0]!.r).toEqual({
      kind: 'change',
      planChanges: [
        { op: 'edit', task: { engineTaskId: '3', title: 'Receipts (part 1)' } },
        {
          op: 'add',
          task: {
            engineTaskId: '3b',
            runRepoId: repoConfig().runRepoId,
            title: 'Receipts (part 2)',
            spec: 'More',
            dependsOn: ['3'],
            repoDir: '/work/repos/acme/api',
          },
        },
      ],
    });
    expect(tasks.get('3')!.title).toBe('Receipts (part 1)');
    expect(tasks.get('3b')).toMatchObject({
      state: 'not_started',
      dependsOn: ['3'],
    });
  });
});

describe('fixing the order of the tasks (never a question)', () => {
  const orderArbiter = (dependsOn: string[]): Arbiter => ({
    review: async () => ({
      kind: 'decide',
      action: 'adjust_plan',
      summary: 'Task 2 waits for task 1.',
      reasoning: 'It builds on task 1’s code.',
      planChanges: [{ op: 'edit', engineTaskId: '2', dependsOn }],
    }),
    resolveAnswer: async () => {
      throw new Error('not asked');
    },
    assume: async () => {
      throw new Error('not used');
    },
  });

  it('under ask, applies a dependency-only edit without asking, keeping only valid dependencies', async () => {
    // 2 itself, an unknown task, and 3 (which depends on 2: a cycle) are dropped.
    const { handler, events, resolved, tasks } = setup({
      autonomy: 'ask',
      arbiter: orderArbiter(['1', '2', 'nope', '3']),
    });
    await handler.onEscalation(escalation('plan'));
    expect(ofType(events, 'question_opened')).toEqual([]);
    expect(resolved).toEqual([
      {
        escalationId: ESC,
        r: {
          kind: 'change',
          planChanges: [{ op: 'edit', task: { engineTaskId: '2', dependsOn: ['1'] } }],
        },
      },
    ]);
    expect(tasks.get('2')!.dependsOn).toEqual(['1']);
    expect(ofType(events, 'decision_made')[0]).toMatchObject({
      decidedBy: 'arbiter',
      action: 'adjust_plan',
    });
  });

  it('isOrderFix holds only for edits that set dependencies and nothing else', () => {
    expect(
      isOrderFix({ action: 'adjust_plan', planChanges: [{ op: 'edit', engineTaskId: '2', dependsOn: ['1'] }] }),
    ).toBe(true);
    expect(
      isOrderFix({
        action: 'adjust_plan',
        planChanges: [{ op: 'edit', engineTaskId: '2', dependsOn: ['1'], spec: 'New spec' }],
      }),
    ).toBe(false);
    expect(
      isOrderFix({ action: 'adjust_plan', planChanges: [{ op: 'remove', engineTaskId: '3' }] }),
    ).toBe(false);
    expect(isOrderFix({ action: 'continue_as_planned', planChanges: [] })).toBe(false);
  });
});

describe('escalation handler on a sliced run', () => {
  it('drops an added task in a repo the escalated task’s slice doesn’t touch, from the decision and the engine', async () => {
    const arbiter: Arbiter = {
      review: async () => ({
        kind: 'decide',
        action: 'adjust_plan',
        summary: 'Add two tasks.',
        reasoning: 'More work.',
        planChanges: [
          {
            op: 'add',
            engineTaskId: '4',
            title: 'In the slice',
            spec: 'A',
            repo: 'acme/api',
            dependsOn: [],
          },
          {
            op: 'add',
            engineTaskId: '5',
            title: 'Elsewhere',
            spec: 'B',
            repo: 'acme/web',
            dependsOn: [],
          },
        ],
      }),
      resolveAnswer: async () => {
        throw new Error('not asked');
      },
      assume: async () => {
        throw new Error('not used');
      },
    };
    const asked: string[] = [];
    const { handler, events, resolved, tasks } = setup({
      autonomy: 'decide',
      arbiter,
      addableRepos: (id) => {
        asked.push(id);
        return new Set([repoConfig().runRepoId]);
      },
    });
    await handler.onEscalation(escalation('plan'));
    expect(asked).toEqual(['2']);
    const [decision] = ofType(events, 'decision_made');
    expect(decision!.planChanges.map((c) => c.engineTaskId)).toEqual(['4']);
    const r = resolved[0]!.r;
    expect(
      r.kind === 'change' && r.planChanges.map((c) => c.task.engineTaskId),
    ).toEqual(['4']);
    expect(tasks.has('5')).toBe(false);
  });
});

describe('answers routing', () => {
  it('awaits each routed answer, keeps a failed route for the redelivery, and leaves the rest to askQuestion', async () => {
    const { tempDir, testContext } = await import('../test/helpers.js');
    const { handleAnswers, routeAnswer } = await import('../questions.js');
    const t = tempDir();
    try {
      const { ctx } = testContext({ workdir: t.dir, repos: [repoConfig()] });
      const applied: string[] = [];
      let fail = true;
      routeAnswer(
        ctx,
        'q1',
        async (a) => void applied.push(`${a.questionId}:${a.optionId}`),
      );
      routeAnswer(ctx, 'q2', async () => {
        if (fail) throw new Error('engine busy');
        applied.push('q2');
      });
      const cmd = {
        id: 'c1',
        type: 'answers' as const,
        payload: {
          answers: [
            { questionId: 'q1', optionId: 'a', text: null, expired: false },
            { questionId: 'q2', optionId: 'a', text: null, expired: false },
            { questionId: 'other', optionId: 'x', text: null, expired: false },
          ],
        },
      };
      await expect(handleAnswers(ctx, cmd)).rejects.toThrow('engine busy');
      expect(applied).toEqual(['q1:a']);
      fail = false;
      await handleAnswers(ctx, cmd);
      // q1 isn't applied twice; q2 is applied on the redelivery.
      expect(applied).toEqual(['q1:a', 'q2']);
    } finally {
      t.cleanup();
    }
  });
});

describe('a review step’s escalation (the engine’s fixer, KAN-121)', () => {
  const fixer = (): EscalationEvent => ({
    ...escalation('code'),
    engineTaskId: '@fixer',
    reason: 'Two findings contradict the spec.',
    evidence: [],
  });
  const failing: Arbiter = {
    review: async () => {
      throw new Error('boom');
    },
    resolveAnswer: async () => {
      throw new Error('not used');
    },
    assume: async () => {
      throw new Error('not used');
    },
  };

  it('asks a question that blocks no task and offers to fix or leave the findings', async () => {
    const { handler, events, resolved, routes } = setup({
      autonomy: 'decide',
      arbiter: failing,
    });
    await handler.onEscalation(fixer());
    expect(ofType(events, 'escalation_opened')[0]).toMatchObject({
      engineTaskId: '@fixer',
    });
    const [q] = ofType(events, 'question_opened');
    expect(q).toMatchObject({
      kind: 'escalation',
      blocksEngineTaskIds: [],
      prompt:
        'The review fixer stopped: Two findings contradict the spec. How should it go on?',
    });
    expect(q!.options.map((o) => [o.id, o.label, o.recommended])).toEqual([
      ['continue_as_planned', 'Fix the findings', true],
      ['leave_findings', 'Leave them as they are', false],
    ]);

    await routes.get(q!.questionId)!({
      questionId: q!.questionId,
      optionId: 'leave_findings',
      text: null,
      expired: false,
    });
    expect(resolved).toEqual([
      {
        escalationId: ESC,
        r: { kind: 'continue', guidance: LEAVE_FINDINGS_GUIDANCE },
      },
    ]);
    expect(ofType(events, 'decision_made')[0]).toMatchObject({
      decidedBy: 'user',
      action: 'continue_as_planned',
      summary: 'Left the findings as they are.',
      planChanges: [],
    });
    expect(ofType(events, 'escalation_resolved')[0]?.outcome).toBe('resolved');
  });

  it.each([
    ['@tester', 'The tester found a test case that conflicts with the spec'],
    ['@review', 'The review ran out of fix passes'],
  ])('names the %s step in its question and blocks no task', async (node, headline) => {
    const { handler, events } = setup({ autonomy: 'decide', arbiter: failing });
    await handler.onEscalation({ ...fixer(), engineTaskId: node });
    const [q] = ofType(events, 'question_opened');
    expect(q).toMatchObject({
      blocksEngineTaskIds: [],
      prompt: `${headline}: Two findings contradict the spec. How should it go on?`,
    });
  });

  it('“Fix the findings” continues the fixer as planned', async () => {
    const { handler, events, resolved, routes } = setup({
      autonomy: 'ask',
      arbiter: failing,
    });
    await handler.onEscalation(fixer());
    const [q] = ofType(events, 'question_opened');
    await routes.get(q!.questionId)!({
      questionId: q!.questionId,
      optionId: 'continue_as_planned',
      text: null,
      expired: false,
    });
    expect(resolved).toEqual([
      { escalationId: ESC, r: { kind: 'continue', guidance: '' } },
    ]);
    expect(ofType(events, 'decision_made')[0]).toMatchObject({
      summary: 'The fixer fixes the findings as planned.',
    });
  });

  it('an arbiter’s drop of the fixer leaves the findings instead of dropping a task', async () => {
    const arbiter: Arbiter = {
      ...failing,
      review: vi.fn(
        async (): Promise<ArbiterVerdict> => ({
          kind: 'decide',
          action: 'drop_tasks',
          summary: 'Drop it.',
          reasoning: 'Not worth it.',
          planChanges: [],
        }),
      ),
    };
    const { handler, resolved } = setup({ autonomy: 'decide', arbiter });
    await handler.onEscalation(fixer());
    expect(resolved).toEqual([
      {
        escalationId: ESC,
        r: { kind: 'continue', guidance: LEAVE_FINDINGS_GUIDANCE },
      },
    ]);
  });
});

describe('a waivable review escalation: accept, fix or stop', () => {
  const failing: Arbiter = {
    review: vi.fn(async () => {
      throw new Error('boom');
    }),
    resolveAnswer: vi.fn(async () => {
      throw new Error('not used');
    }),
    assume: vi.fn(async () => {
      throw new Error('not used');
    }),
  };
  /** An arbiter that always gives `verdict` and never reads an answer. */
  const scripted = (verdict: ArbiterVerdict): Arbiter => ({
    review: vi.fn(async () => verdict),
    resolveAnswer: vi.fn(async () => {
      throw new Error('the arbiter must not read a waivable answer');
    }),
    assume: vi.fn(async () => {
      throw new Error('not used');
    }),
  });
  const step = (
    node: '@tester' | '@review' | '@fixer',
    over: Partial<EscalationEvent> = {},
  ): EscalationEvent => ({
    ...escalation('code'),
    engineTaskId: node,
    source: node === '@review' ? 'review' : 'tester',
    findings: ['plan-T1'],
    cases: ['T1'],
    reason: 'Case T1 contradicts the spec.',
    evidence: [],
    ...(node === '@review' ? { reviewEscalation: 1 as const } : {}),
    ...over,
  });
  const optionsOf = (q: Extract<RunnerEvent, { type: 'question_opened' }>) =>
    q.options.map((o) => [o.id, o.label, o.recommended]);
  const answer = async (
    routes: Map<string, AnswerRoute>,
    questionId: string,
    a: { optionId?: string | null; text?: string | null; byExpiry?: boolean },
  ) =>
    routes.get(questionId)!({
      questionId,
      optionId: a.optionId ?? null,
      text: a.text ?? null,
      expired: false,
      ...(a.byExpiry ? { byExpiry: true } : {}),
    });
  const waivesAnything = (resolved: { r: Resolution }[]) =>
    resolved.some((x) => x.r.kind === 'continue' && x.r.waive !== undefined);

  it('@tester, the arbiter failing twice: fix the findings (recommended) or accept how it works now', async () => {
    const { handler, events } = setup({ autonomy: 'ask', arbiter: failing });
    await handler.onEscalation(step('@tester'));
    const [q] = ofType(events, 'question_opened');
    expect(q!.prompt).toBe(
      'The tester found a test case that conflicts with the spec: Case T1 contradicts the spec. How should it go on?',
    );
    expect(optionsOf(q!)).toEqual([
      ['continue_as_planned', 'Fix the findings', true],
      ['waive_cases', 'Accept how it works now', false],
    ]);
    expect(q!.options[1]!.detail).toBe(
      'The case stays as it works now; it is reported as waived, not passed.',
    );
    expect(q!.recommendationReason).toContain('24 hours');
  });

  it('answering waive_cases waives the findings and records the user’s waive_cases decision', async () => {
    const { handler, events, resolved, routes } = setup({
      autonomy: 'ask',
      arbiter: failing,
    });
    await handler.onEscalation(step('@tester'));
    const [q] = ofType(events, 'question_opened');
    await answer(routes, q!.questionId, { optionId: 'waive_cases' });
    expect(resolved).toEqual([
      {
        escalationId: ESC,
        r: { kind: 'continue', waive: ['plan-T1'], guidance: 'Accepted as it works now.' },
      },
    ]);
    expect(ofType(events, 'decision_made')[0]).toMatchObject({
      decidedBy: 'user',
      questionId: q!.questionId,
      action: 'waive_cases',
      summary: 'Accepted how it works now: T1.',
    });
    expect(ofType(events, 'escalation_resolved')[0]?.outcome).toBe('resolved');
  });

  it('answering waive_cases with text gives the text as the waived case’s guidance', async () => {
    const { handler, events, resolved, routes } = setup({ autonomy: 'ask', arbiter: failing });
    await handler.onEscalation(step('@tester'));
    const [q] = ofType(events, 'question_opened');
    await answer(routes, q!.questionId, { optionId: 'waive_cases', text: 'Fine as is.' });
    expect(resolved[0]!.r).toEqual({ kind: 'continue', waive: ['plan-T1'], guidance: 'Fine as is.' });
  });

  it('a first @review offers fix, accept and stop; stop_review stops the review', async () => {
    const { handler, events, resolved, routes } = setup({
      autonomy: 'ask',
      arbiter: failing,
    });
    await handler.onEscalation(step('@review'));
    const [q] = ofType(events, 'question_opened');
    expect(optionsOf(q!)).toEqual([
      ['continue_as_planned', 'Fix the findings', true],
      ['waive_cases', 'Accept how it works now', false],
      ['stop_review', 'Stop the review', false],
    ]);
    await answer(routes, q!.questionId, { optionId: 'stop_review' });
    expect(resolved).toEqual([{ escalationId: ESC, r: { kind: 'stop' } }]);
    expect(ofType(events, 'decision_made')[0]).toMatchObject({
      action: 'other',
      summary: 'Stopped the review.',
    });
    expect(ofType(events, 'escalation_resolved')).toEqual([
      { type: 'escalation_resolved', escalationId: ESC, outcome: 'resolved' },
    ]);
  });

  it('a second @review offers only accept and stop, stop recommended', async () => {
    const { handler, events, resolved, routes } = setup({
      autonomy: 'ask',
      arbiter: failing,
    });
    await handler.onEscalation(step('@review', { reviewEscalation: 2 }));
    const [q] = ofType(events, 'question_opened');
    expect(optionsOf(q!)).toEqual([
      ['waive_cases', 'Accept how it works now', false],
      ['stop_review', 'Stop the review', true],
    ]);
    // A free-text answer on a second review can't continue: the recommended stop applies.
    await answer(routes, q!.questionId, { text: 'Try once more.' });
    expect(resolved).toEqual([{ escalationId: ESC, r: { kind: 'stop' } }]);
  });

  it.each(['decide', 'ask'] as const)(
    'an arbiter continue_as_planned on a second @review (%s) opens the step’s question and resolves nothing',
    async (autonomy) => {
      const arbiter = scripted({
        kind: 'decide',
        action: 'continue_as_planned',
        summary: 'One more pass.',
        reasoning: 'Close.',
        planChanges: [],
      });
      const { handler, events, resolved } = setup({ autonomy, arbiter });
      await handler.onEscalation(step('@review', { reviewEscalation: 2 }));
      expect(resolved).toEqual([]);
      expect(ofType(events, 'decision_made')).toEqual([]);
      const [q] = ofType(events, 'question_opened');
      expect(optionsOf(q!)).toEqual([
        ['waive_cases', 'Accept how it works now', false],
        ['stop_review', 'Stop the review', true],
      ]);
      expect(arbiter.review).toHaveBeenCalledTimes(1);
    },
  );

  it('@fixer with findings offers fix and accept', async () => {
    const { handler, events } = setup({ autonomy: 'ask', arbiter: failing });
    await handler.onEscalation(step('@fixer'));
    const [q] = ofType(events, 'question_opened');
    expect(optionsOf(q!)).toEqual([
      ['continue_as_planned', 'Fix the findings', true],
      ['waive_cases', 'Accept how it works now', false],
    ]);
  });

  it('“Fix the findings” continues with the user’s text', async () => {
    const { handler, events, resolved, routes } = setup({ autonomy: 'ask', arbiter: failing });
    await handler.onEscalation(step('@tester'));
    const [q] = ofType(events, 'question_opened');
    await answer(routes, q!.questionId, { optionId: 'continue_as_planned', text: 'Use cents.' });
    expect(resolved).toEqual([
      { escalationId: ESC, r: { kind: 'continue', guidance: 'Use cents.' } },
    ]);
    expect(ofType(events, 'decision_made')[0]).toMatchObject({
      action: 'continue_as_planned',
      decidedBy: 'user',
    });
  });

  /** An arbiter that asks `question` and reads answers with `read` (throws when not given). */
  const asking = (
    question: Extract<ArbiterVerdict, { kind: 'ask' }>['question'],
    read?: Awaited<ReturnType<Arbiter['resolveAnswer']>>,
  ): Arbiter => ({
    review: vi.fn(async () => ({ kind: 'ask', question }) as ArbiterVerdict),
    resolveAnswer: vi.fn(async () => {
      if (!read) throw new Error('the arbiter is down');
      return read;
    }),
    assume: vi.fn(async () => {
      throw new Error('not used');
    }),
  });
  const ownQuestion = {
    prompt: 'Setup fails because the fake API replies “ok”, so no run reaches running. Which way?',
    reason: 'The three cases never ran: setup failed on the fake API’s reply, not on the code under review.',
    options: [
      {
        id: 'continue_as_planned:fake-api',
        label: 'Make the fake API reply valid JSON',
        detail: 'Change the gx-fake setup reply to the JSON setup expects, then run TP-3, TP-4 and TP-6 again.',
        recommended: false,
      },
      {
        id: 'waive_cases',
        label: 'Accept them, covered by the usage specs',
        detail: 'TP-3, TP-4 and TP-6 are reported as waived.',
        recommended: false,
      },
      {
        id: 'stop_review',
        label: 'Stop the review',
        detail: 'The PR stays a draft with the three cases named.',
        recommended: true,
      },
    ],
    recommendationReason: 'The cases need a run that reaches running; nothing in this PR can fix the fake.',
  };

  it('an arbiter’s own review step question is asked as it wrote it', async () => {
    const arbiter = asking(ownQuestion);
    const { handler, events } = setup({ autonomy: 'ask', arbiter });
    await handler.onEscalation(step('@review'));
    const [q] = ofType(events, 'question_opened');
    expect(q).toMatchObject({
      prompt: ownQuestion.prompt,
      reason: ownQuestion.reason,
      recommendationReason: ownQuestion.recommendationReason,
    });
    expect(q!.options).toEqual(ownQuestion.options);
    expect(arbiter.review).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'ids that aren’t step actions',
      '@tester',
      {},
      [
        { id: 'a', label: 'Euros', detail: 'Keep the spec.', recommended: true },
        { id: 'x', label: 'Cents', detail: 'Change it.', recommended: false },
      ],
    ],
    [
      'stop_review on @tester',
      '@tester',
      {},
      [
        { id: 'continue_as_planned', label: 'Fix', detail: 'Fix it.', recommended: true },
        { id: 'stop_review', label: 'Stop', detail: 'Stop.', recommended: false },
      ],
    ],
    [
      'a fix pass on a second @review',
      '@review',
      { reviewEscalation: 2 as const },
      [
        { id: 'continue_as_planned', label: 'Fix', detail: 'Fix it.', recommended: false },
        { id: 'stop_review', label: 'Stop', detail: 'Stop.', recommended: true },
      ],
    ],
    [
      'an accept recommended',
      '@tester',
      {},
      [
        { id: 'continue_as_planned', label: 'Fix', detail: 'Fix it.', recommended: false },
        { id: 'waive_cases', label: 'Accept', detail: 'Accept it.', recommended: true },
      ],
    ],
  ] as const)(
    'a review step question with %s is an arbiter failure, ending in the step’s fixed options',
    async (_what, node, over, options) => {
      const arbiter = asking({ ...ownQuestion, options: options.map((o) => ({ ...o })) });
      const { handler, events } = setup({ autonomy: 'ask', arbiter });
      await handler.onEscalation(step(node, over));
      expect(arbiter.review).toHaveBeenCalledTimes(2);
      expect(ofType(events, 'error')).toHaveLength(2);
      const [q] = ofType(events, 'question_opened');
      expect(q!.options.every((o) => !options.some((x) => x.label === o.label))).toBe(true);
    },
  );

  it('a fix option of the arbiter’s question: the arbiter writes the fixer’s guidance', async () => {
    const arbiter = asking(ownQuestion, {
      action: 'continue_as_planned',
      summary: 'The fixer makes the fake reply valid JSON.',
      reasoning: 'You chose to fix the fake API.',
      guidance: 'Make gx-fake reply with the setup JSON, then rerun TP-3, TP-4, TP-6.',
      planChanges: [],
    });
    const { handler, events, resolved, routes } = setup({ autonomy: 'ask', arbiter });
    await handler.onEscalation(step('@review'));
    const [q] = ofType(events, 'question_opened');
    await answer(routes, q!.questionId, { optionId: 'continue_as_planned:fake-api' });
    expect(arbiter.resolveAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ escalationId: ESC }),
      { optionId: 'continue_as_planned:fake-api' },
    );
    expect(resolved).toEqual([
      {
        escalationId: ESC,
        r: {
          kind: 'continue',
          guidance: 'Make gx-fake reply with the setup JSON, then rerun TP-3, TP-4, TP-6.',
        },
      },
    ]);
    expect(ofType(events, 'decision_made')[0]).toMatchObject({
      decidedBy: 'user',
      action: 'continue_as_planned',
      summary: 'The fixer makes the fake reply valid JSON.',
    });
  });

  it('a fix option when the arbiter can’t read the answer: the option’s detail and the user’s words are the guidance', async () => {
    const arbiter = asking(ownQuestion);
    const { handler, resolved, routes, events } = setup({ autonomy: 'ask', arbiter });
    await handler.onEscalation(step('@review'));
    const [q] = ofType(events, 'question_opened');
    await answer(routes, q!.questionId, {
      optionId: 'continue_as_planned:fake-api',
      text: 'Keep the canned reply for the other scenarios.',
    });
    expect(resolved[0]!.r).toEqual({
      kind: 'continue',
      guidance: `${ownQuestion.options[0]!.detail}\n\nKeep the canned reply for the other scenarios.`,
    });
  });

  it('accept and stop options of the arbiter’s question apply without the arbiter', async () => {
    for (const [optionId, r] of [
      ['waive_cases', { kind: 'continue', waive: ['plan-T1'], guidance: 'Accepted as it works now.' }],
      ['stop_review', { kind: 'stop' }],
    ] as const) {
      const arbiter = asking(ownQuestion);
      const { handler, resolved, routes, events } = setup({ autonomy: 'ask', arbiter });
      await handler.onEscalation(step('@review'));
      const [q] = ofType(events, 'question_opened');
      await answer(routes, q!.questionId, { optionId });
      expect(resolved).toEqual([{ escalationId: ESC, r }]);
      expect(arbiter.resolveAnswer).not.toHaveBeenCalled();
    }
  });

  it('an answer in the user’s own words: the arbiter’s reading picks the step’s action', async () => {
    const arbiter = asking(ownQuestion, {
      action: 'waive_cases',
      summary: 'Accepted.',
      reasoning: 'The user accepts them.',
      guidance: 'Covered by the usage specs.',
      planChanges: [],
    });
    const { handler, resolved, routes, events } = setup({ autonomy: 'ask', arbiter });
    await handler.onEscalation(step('@review'));
    const [q] = ofType(events, 'question_opened');
    await answer(routes, q!.questionId, { text: 'They are covered by the usage specs, accept them.' });
    expect(resolved[0]!.r).toEqual({
      kind: 'continue',
      waive: ['plan-T1'],
      guidance: 'Covered by the usage specs.',
    });
  });

  it('an expired arbiter’s question applies its recommended fix with the option’s guidance, and never waives', async () => {
    const question = {
      ...ownQuestion,
      options: ownQuestion.options.map((o) => ({
        ...o,
        recommended: o.id === 'continue_as_planned:fake-api',
      })),
    };
    const { handler, resolved, routes, events } = setup({ autonomy: 'ask', arbiter: asking(question) });
    await handler.onEscalation(step('@review'));
    const [q] = ofType(events, 'question_opened');
    await answer(routes, q!.questionId, { optionId: 'continue_as_planned:fake-api', byExpiry: true });
    expect(resolved).toEqual([
      { escalationId: ESC, r: { kind: 'continue', guidance: ownQuestion.options[0]!.detail } },
    ]);
    expect(waivesAnything(resolved)).toBe(false);
  });

  it('the arbiter’s question is answered against its own options after a resume', async () => {
    const pending = new Map();
    const first = setup({ autonomy: 'ask', arbiter: asking(ownQuestion), pending });
    await first.handler.onEscalation(step('@review'));
    const [q] = ofType(first.events, 'question_opened');
    // A new runner, the pending escalation restored from the checkpoint.
    const second = setup({ autonomy: 'ask', arbiter: asking(ownQuestion), pending });
    await second.handler.onAnswer(q!.questionId, {
      questionId: q!.questionId,
      optionId: 'continue_as_planned:fake-api',
      text: null,
      expired: false,
    });
    expect(second.resolved[0]!.r).toEqual({
      kind: 'continue',
      guidance: ownQuestion.options[0]!.detail,
    });
  });

  it.each([
    ['@tester', {}, 'continue_as_planned', { kind: 'continue', guidance: '' }],
    ['@review', { reviewEscalation: 1 as const }, 'continue_as_planned', { kind: 'continue', guidance: '' }],
    ['@review', { reviewEscalation: 2 as const }, 'stop_review', { kind: 'stop' }],
  ] as const)(
    'an expired %s question applies its recommended option and never waives',
    async (node, over, recommended, r) => {
      const { handler, events, resolved, routes } = setup({ autonomy: 'ask', arbiter: failing });
      await handler.onEscalation(step(node, over));
      const [q] = ofType(events, 'question_opened');
      expect(q!.options.find((o) => o.recommended)!.id).toBe(recommended);
      await answer(routes, q!.questionId, { optionId: recommended, byExpiry: true });
      expect(resolved).toEqual([{ escalationId: ESC, r }]);
      expect(waivesAnything(resolved)).toBe(false);
      expect(ofType(events, 'decision_made')).toEqual([]);
      expect(ofType(events, 'escalation_resolved')[0]?.outcome).toBe('resolved');
    },
  );

  it('an expired answer carrying waive_cases still doesn’t waive', async () => {
    const { handler, events, resolved, routes } = setup({ autonomy: 'ask', arbiter: failing });
    await handler.onEscalation(step('@tester'));
    const [q] = ofType(events, 'question_opened');
    await answer(routes, q!.questionId, { optionId: 'waive_cases', byExpiry: true });
    expect(waivesAnything(resolved)).toBe(false);
  });

  const waiveVerdict: ArbiterVerdict = {
    kind: 'decide',
    action: 'waive_cases',
    summary: 'Accept T1 as it works now.',
    reasoning: 'The behaviour is reasonable.',
    guidance: 'Cents are fine here.',
    planChanges: [],
  };

  it('under decide, an arbiter waive_cases on @tester waives without a question', async () => {
    const { handler, events, resolved } = setup({
      autonomy: 'decide',
      arbiter: scripted(waiveVerdict),
    });
    await handler.onEscalation(step('@tester'));
    expect(ofType(events, 'question_opened')).toEqual([]);
    expect(resolved).toEqual([
      {
        escalationId: ESC,
        r: { kind: 'continue', guidance: 'Cents are fine here.', waive: ['plan-T1'] },
      },
    ]);
    expect(ofType(events, 'decision_made')[0]).toMatchObject({
      decidedBy: 'arbiter',
      action: 'waive_cases',
    });
  });

  it('under ask, an arbiter waive_cases becomes option b of the step’s question; answering b waives', async () => {
    const arbiter = scripted(waiveVerdict);
    const { handler, events, resolved, routes } = setup({ autonomy: 'ask', arbiter });
    await handler.onEscalation(step('@tester'));
    expect(resolved).toEqual([]);
    expect(arbiter.review).toHaveBeenCalledTimes(1);
    const [q] = ofType(events, 'question_opened');
    expect(q!.options).toEqual([
      expect.objectContaining({ id: 'continue_as_planned', recommended: true }),
      {
        id: 'b',
        label: 'Do what the arbiter proposes',
        detail: 'Accept T1 as it works now.',
        recommended: false,
      },
    ]);
    await answer(routes, q!.questionId, { optionId: 'b' });
    expect(resolved).toEqual([
      {
        escalationId: ESC,
        r: { kind: 'continue', guidance: 'Cents are fine here.', waive: ['plan-T1'] },
      },
    ]);
    expect(ofType(events, 'decision_made')[0]).toMatchObject({
      decidedBy: 'user',
      action: 'waive_cases',
    });
  });

  it('under decide, an arbiter waive_cases on a second @review is applied', async () => {
    const { handler, resolved } = setup({ autonomy: 'decide', arbiter: scripted(waiveVerdict) });
    await handler.onEscalation(step('@review', { reviewEscalation: 2 }));
    expect(resolved[0]!.r).toEqual({
      kind: 'continue',
      guidance: 'Cents are fine here.',
      waive: ['plan-T1'],
    });
  });

  it('a waive_cases verdict on a task escalation is an arbiter failure, ending in the task’s no-AI question', async () => {
    const arbiter = scripted(waiveVerdict);
    const { handler, events, resolved } = setup({ autonomy: 'decide', arbiter });
    await handler.onEscalation(escalation('code'));
    expect(arbiter.review).toHaveBeenCalledTimes(2);
    expect(ofType(events, 'error').map((e) => e.step)).toEqual([
      `agent_invalid:arbiter:${ESC}`,
      `agent_invalid:arbiter:${ESC}`,
    ]);
    expect(resolved).toEqual([]);
    expect(ofType(events, 'decision_made')).toEqual([]);
    const [q] = ofType(events, 'question_opened');
    expect(optionsOf(q!)).toEqual([
      ['continue_as_planned', 'Continue as planned', true],
      ['drop_task', 'Drop this task', false],
    ]);
  });

  it('an engine that refuses the resolution asks the question again and resolves nothing', async () => {
    const events: RunnerEvent[] = [];
    const routes = new Map<string, AnswerRoute>();
    const pending = new Map();
    const handler = createEscalationHandler({
      api: { emit: (e) => void events.push(e), flush: async () => {} },
      engine: {
        resolve: async () => {
          throw new Error('unknown_finding');
        },
      },
      arbiter: failing,
      config: { autonomy: 'ask', prd: '# PRD', repos: [repoConfig()] },
      tasks: chain(),
      repoDir: () => '/x',
      routeAnswer: (id, route) => void routes.set(id, route),
      pending,
    });
    await handler.onEscalation(step('@tester'));
    const [q] = ofType(events, 'question_opened');
    await answer(routes, q!.questionId, { optionId: 'waive_cases' });
    expect(ofType(events, 'decision_made')).toEqual([]);
    expect(ofType(events, 'escalation_resolved')).toEqual([]);
    // The answered question is gone; a new one with the step's options takes its place.
    expect(pending.has(q!.questionId)).toBe(false);
    const [, again] = ofType(events, 'question_opened');
    expect(again!.questionId).not.toBe(q!.questionId);
    expect(pending.has(again!.questionId)).toBe(true);
    expect(optionsOf(again!)).toEqual([
      ['continue_as_planned', 'Fix the findings', true],
      ['waive_cases', 'Accept how it works now', false],
    ]);
  });

  it('a fix_budget_spent refusal on a @review asks again with only accept and stop', async () => {
    const events: RunnerEvent[] = [];
    const routes = new Map<string, AnswerRoute>();
    const resolved: Resolution[] = [];
    const handler = createEscalationHandler({
      api: { emit: (e) => void events.push(e), flush: async () => {} },
      engine: {
        resolve: async (_id, r) => {
          if (r.kind === 'continue' && !r.waive?.length)
            throw new Error('graph-execution refused the resolution of E3 (exit 1): fix_budget_spent');
          resolved.push(r);
        },
      },
      arbiter: failing,
      config: { autonomy: 'ask', prd: '# PRD', repos: [repoConfig()] },
      tasks: chain(),
      repoDir: () => '/x',
      routeAnswer: (id, route) => void routes.set(id, route),
      pending: new Map(),
    });
    await handler.onEscalation(step('@review', { reviewEscalation: 1 }));
    const [q] = ofType(events, 'question_opened');
    await answer(routes, q!.questionId, { optionId: 'continue_as_planned', byExpiry: true });
    const [, again] = ofType(events, 'question_opened');
    expect(optionsOf(again!)).toEqual([
      ['waive_cases', 'Accept how it works now', false],
      ['stop_review', 'Stop the review', true],
    ]);
    await answer(routes, again!.questionId, { optionId: 'stop_review', byExpiry: true });
    expect(resolved).toEqual([{ kind: 'stop' }]);
  });
});
