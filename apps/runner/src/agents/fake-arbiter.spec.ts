import { FakeArbiter, withDependents } from './fake-arbiter.js';
import type { EscalationInput } from './types.js';

const input = (over: Partial<EscalationInput> = {}): EscalationInput => ({
  escalationId: '0190a3b4-0000-7000-8000-0000000000e1',
  engineTaskId: '2',
  category: 'spec',
  reason: 'The spec and the code disagree.',
  evidence: [{ type: 'spec', quote: 'Pay by card.' }],
  findings: [],
  cases: [],
  autonomy: 'ask',
  prd: '# Shop',
  task: {
    engineTaskId: '2',
    title: 'Checkout',
    spec: 'Pay by card.',
    state: 'escalated',
  },
  tasks: [
    { engineTaskId: '1', title: 'Cart', state: 'merged', dependsOn: [] },
    {
      engineTaskId: '2',
      title: 'Checkout',
      state: 'escalated',
      dependsOn: ['1'],
    },
    {
      engineTaskId: '3',
      title: 'Receipts',
      state: 'not_started',
      dependsOn: ['2'],
    },
    {
      engineTaskId: '4',
      title: 'Emails',
      state: 'not_started',
      dependsOn: ['3'],
    },
    { engineTaskId: '5', title: 'Docs', state: 'running', dependsOn: ['1'] },
  ],
  ...over,
});

describe('FakeArbiter.review', () => {
  const arbiter = new FakeArbiter();

  it('always asks under ask', async () => {
    for (const category of ['plan', 'spec', 'code'] as const) {
      const v = await arbiter.review(input({ autonomy: 'ask', category }));
      expect(v.kind).toBe('ask');
    }
  });

  it('always decides under decide', async () => {
    for (const category of ['plan', 'spec', 'code'] as const) {
      expect(
        await arbiter.review(input({ autonomy: 'decide', category })),
      ).toMatchObject({ kind: 'decide', action: 'continue_as_planned' });
    }
  });

  it('writes 3 options, a recommended', async () => {
    const v = await arbiter.review(input({ autonomy: 'ask' }));
    if (v.kind !== 'ask') throw new Error('expected a question');
    expect(
      v.question.options.map((o) => [o.id, o.label, o.recommended]),
    ).toEqual([
      ['a', 'Continue as planned', true],
      ['b', 'Change the plan for this task', false],
      ['c', 'Drop this task and its dependents', false],
    ]);
    expect(v.question.evidence).toEqual([
      { type: 'spec', quote: 'Pay by card.' },
    ]);
  });

  it('follows the scenario’s forced arbiter for that task', async () => {
    const asks = new FakeArbiter({
      taskSeconds: 0,
      escalate: { task: 2, category: 'code', arbiter: 'ask' },
    });
    expect(
      (await asks.review(input({ autonomy: 'decide', category: 'code' }))).kind,
    ).toBe('ask');
    const decides = new FakeArbiter({
      taskSeconds: 0,
      escalate: [{ task: 2, category: 'spec', arbiter: 'decide' }],
    });
    expect((await decides.review(input({ autonomy: 'ask' }))).kind).toBe(
      'decide',
    );
    // Another task isn't forced.
    expect(
      (await decides.review(input({ autonomy: 'ask', engineTaskId: '3' })))
        .kind,
    ).toBe('ask');
  });

  const review = (over: Partial<EscalationInput> = {}) =>
    input({
      engineTaskId: '@tester',
      findings: ['plan-T1'],
      cases: ['T1'],
      task: { engineTaskId: '@tester', title: 'Live tester', spec: '', state: 'escalated' },
      ...over,
    });

  it('waives a review step’s cases when the scenario says waive', async () => {
    const a = new FakeArbiter({
      taskSeconds: 0,
      reviewEscalate: { node: '@tester', findings: ['plan-T1'], arbiter: 'waive' },
    });
    for (const autonomy of ['ask', 'decide'] as const)
      expect(await a.review(review({ autonomy }))).toEqual({
        kind: 'decide',
        action: 'waive_cases',
        summary: expect.stringContaining('T1'),
        reasoning: expect.any(String),
        guidance: 'Accepted as it works now.',
        planChanges: [],
      });
  });

  it('reads the n-th @review item for review escalation n', async () => {
    const a = new FakeArbiter({
      taskSeconds: 0,
      reviewEscalate: [
        { node: '@review', findings: ['plan-T1'], arbiter: 'ask' },
        { node: '@review', findings: ['plan-T2'], arbiter: 'waive' },
      ],
    });
    const at = (reviewEscalation: 1 | 2) =>
      review({ engineTaskId: '@review', autonomy: 'decide', reviewEscalation });
    expect((await a.review(at(1))).kind).toBe('ask');
    expect(await a.review(at(2))).toMatchObject({ kind: 'decide', action: 'waive_cases' });
    const decides = new FakeArbiter({
      taskSeconds: 0,
      reviewEscalate: { node: '@tester', findings: ['plan-T1'], arbiter: 'decide' },
    });
    expect(await decides.review(review({ autonomy: 'ask' }))).toMatchObject({
      kind: 'decide',
      action: 'continue_as_planned',
    });
  });

  it('an unscripted review escalation follows the autonomy as before', async () => {
    const a = new FakeArbiter({ taskSeconds: 0 });
    expect((await a.review(review({ autonomy: 'ask' }))).kind).toBe('ask');
    expect(await a.review(review({ autonomy: 'decide' }))).toMatchObject({
      kind: 'decide',
      action: 'continue_as_planned',
    });
  });
});

describe('FakeArbiter.resolveAnswer', () => {
  const arbiter = new FakeArbiter();

  it('a continues as planned', async () => {
    expect(
      await arbiter.resolveAnswer(input(), { optionId: 'a' }),
    ).toMatchObject({ action: 'continue_as_planned', planChanges: [] });
  });

  it('b edits the escalated task’s spec with the free text', async () => {
    expect(
      await arbiter.resolveAnswer(input(), {
        optionId: 'b',
        text: 'Also accept PayPal.',
      }),
    ).toMatchObject({
      action: 'adjust_plan',
      planChanges: [
        {
          op: 'edit',
          engineTaskId: '2',
          spec: 'Pay by card.\n\nAlso accept PayPal.',
        },
      ],
    });
  });

  it('c drops the task and its not-merged dependents', async () => {
    const d = await arbiter.resolveAnswer(input(), { optionId: 'c' });
    expect(d.action).toBe('drop_tasks');
    expect(d.planChanges).toEqual([
      { op: 'remove', engineTaskId: '2' },
      { op: 'remove', engineTaskId: '3' },
      { op: 'remove', engineTaskId: '4' },
    ]);
  });

  it('free text alone continues with it as guidance', async () => {
    expect(
      await arbiter.resolveAnswer(input(), { text: 'Use the v2 API.' }),
    ).toMatchObject({
      action: 'continue_as_planned',
      guidance: 'Use the v2 API.',
      planChanges: [],
    });
  });

  it('refuses an unknown option', async () => {
    await expect(
      arbiter.resolveAnswer(input(), { optionId: 'z' }),
    ).rejects.toThrow('Unknown option z');
  });
});

it('withDependents follows indirect dependencies in plan order', () => {
  expect(withDependents(input().tasks, '2')).toEqual(['2', '3', '4']);
  expect(withDependents(input().tasks, '1')).toEqual(['1', '2', '3', '4', '5']);
});

it('asks a review step with the step’s actions as option ids, its fix naming the findings', async () => {
  const arbiter = new FakeArbiter();
  const review = input({
    engineTaskId: '@review',
    findings: ['plan-TP-3'],
    cases: ['TP-3'],
    reviewEscalation: 1,
  });
  const verdict = await arbiter.review(review);
  expect(verdict.kind).toBe('ask');
  if (verdict.kind !== 'ask') return;
  expect(verdict.question.options.map((o) => [o.id, o.recommended])).toEqual([
    ['continue_as_planned', true],
    ['waive_cases', false],
    ['stop_review', false],
  ]);
  expect(verdict.question.options[0]!.label).toBe('Fix plan-TP-3');
  expect(
    await arbiter.resolveAnswer(review, { optionId: 'continue_as_planned' }),
  ).toMatchObject({ action: 'continue_as_planned', guidance: 'Fix plan-TP-3 as the spec describes.' });
  // A second review: only accept or stop, stop recommended.
  const second = await arbiter.review({ ...review, reviewEscalation: 2 });
  if (second.kind !== 'ask') throw new Error('expected a question');
  expect(second.question.options.map((o) => [o.id, o.recommended])).toEqual([
    ['waive_cases', false],
    ['stop_review', true],
  ]);
});
