import {
  decisions,
  escalations,
  questionBlocks,
  questions,
  runEvents,
  slices,
  taskDeps,
  tasks,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { uuidv7 } from 'uuidv7';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { SEED_SECRET_VALUE, seedRun, seedSandbox } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import { toQuestionViews } from '../../modules/questions/service.js';
import { getRunDetail } from '../../modules/runs/service.js';

let deps: TestDeps;
let app: FastifyInstance;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await deps?.close();
});
beforeEach(() => deps.clock.set(TEST_START_TIME));

const seqs = new Map<string, number>();

async function post(token: string, events: unknown[], seq?: number) {
  const n = seq ?? (seqs.get(token) ?? 0) + 1;
  seqs.set(token, Math.max(n, seqs.get(token) ?? 0));
  const res = await app.inject({
    method: 'POST',
    url: '/runner/v1/events',
    headers: { authorization: `Bearer ${token}` },
    payload: { seq: n, events },
  });
  expect(res.statusCode, res.body).toBe(200);
  return n;
}

/** A seeded run with a chain 1 → 2 → 3, task 1 merged and task 2 running. */
async function chainRun() {
  const seeded = await seedRun(deps, { status: 'running' });
  const { token } = await seedSandbox(deps, seeded.run.id);
  await app.inject({
    method: 'POST',
    url: '/runner/v1/hello',
    headers: { authorization: `Bearer ${token}` },
    payload: { generation: 1 },
  });
  const planned = ['1', '2', '3'].map((id) => ({
    engineTaskId: id,
    runRepoId: seeded.runRepo.id,
    title: `Task ${id}`,
    spec: `Spec ${id}`,
    dependsOn: id === '1' ? [] : [String(Number(id) - 1)],
  }));
  const st = (id: string, state: string) => ({
    type: 'task_state',
    engineTaskId: id,
    state,
    summary: null,
  });
  await post(token, [
    { type: 'tasks_planned', tasks: planned, replaces: false },
    st('1', 'running'),
    st('1', 'validating'),
    st('1', 'merging'),
    st('1', 'merged'),
    st('2', 'running'),
  ]);
  return { ...seeded, token };
}

const opened = (escalationId: string, category = 'spec') => ({
  type: 'escalation_opened',
  escalationId,
  engineTaskId: '2',
  category,
  reason: `The key ${SEED_SECRET_VALUE} is rejected.`,
  evidence: [{ type: 'spec', quote: `Use ${SEED_SECRET_VALUE}.` }],
});

const decision = (over: Record<string, unknown>) => ({
  type: 'decision_made',
  decisionId: uuidv7(),
  decidedBy: 'arbiter',
  escalationId: null,
  questionId: null,
  action: 'continue_as_planned',
  summary: 'Continue as planned.',
  reasoning: 'The spec is clear enough.',
  guidance: 'Keep to the spec.',
  planChanges: [],
  ...over,
});

const taskOf = async (runId: string, engineTaskId: string) =>
  (
    await deps.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.runId, runId), eq(tasks.engineTaskId, engineTaskId)))
  )[0]!;
const escOf = async (id: string) =>
  (await deps.db.select().from(escalations).where(eq(escalations.id, id)))[0];
const eventTypes = async (runId: string) =>
  (
    await deps.db
      .select()
      .from(runEvents)
      .where(eq(runEvents.runId, runId))
      .orderBy(asc(runEvents.id))
  ).map((e) => e.type);

describe('escalation_opened', () => {
  it('saves the escalation (redacted), marks the task escalated, and ignores a repeat', async () => {
    const r = await chainRun();
    const id = uuidv7();
    await post(r.token, [opened(id)]);
    expect(await escOf(id)).toMatchObject({
      runId: r.run.id,
      category: 'spec',
      status: 'reviewing',
      reason: 'The key •••• is rejected.',
      evidence: [{ type: 'spec', quote: 'Use ••••.' }],
      resolvedAt: null,
    });
    expect((await taskOf(r.run.id, '2')).state).toBe('escalated');
    const types = await eventTypes(r.run.id);
    expect(types.slice(-2)).toEqual(['task.state', 'escalation.opened']);

    // Another batch with the same escalation id changes nothing.
    await post(r.token, [opened(id)]);
    expect(await eventTypes(r.run.id)).toEqual(types);
  });

  it('keeps the task escalated when the engine reported it first', async () => {
    const r = await chainRun();
    await post(r.token, [
      {
        type: 'task_state',
        engineTaskId: '2',
        state: 'escalated',
        summary: null,
      },
      opened(uuidv7()),
    ]);
    expect((await taskOf(r.run.id, '2')).state).toBe('escalated');
    expect(
      (await eventTypes(r.run.id)).filter((t) => t === 'task.state'),
    ).toHaveLength(6);
  });
});

describe('decision_made by the arbiter', () => {
  it('records the decision and resolves the escalation; the task state waits for the engine', async () => {
    const r = await chainRun();
    const esc = uuidv7();
    const dec = decision({
      escalationId: esc,
      reasoning: `Because ${SEED_SECRET_VALUE}.`,
    });
    await post(r.token, [opened(esc, 'code'), dec]);
    const [row] = await deps.db
      .select()
      .from(decisions)
      .where(eq(decisions.id, dec.decisionId as string));
    expect(row).toMatchObject({
      runId: r.run.id,
      escalationId: esc,
      decidedBy: 'arbiter',
      action: 'continue_as_planned',
      reasoning: 'Because ••••.',
    });
    expect(await escOf(esc)).toMatchObject({
      status: 'resolved',
      resolvedAt: deps.clock.now(),
    });
    expect((await taskOf(r.run.id, '2')).state).toBe('escalated');
    expect((await eventTypes(r.run.id)).at(-1)).toBe('decision.made');

    const detail = await getRunDetail(
      deps,
      r.user.id,
      toApiId('run', r.run.id),
    );
    expect(detail.decisions).toEqual([
      expect.objectContaining({
        taskSeq: 2,
        by: 'arbiter',
        question: 'The key •••• is rejected.',
        outcome: 'Continue as planned.',
      }),
    ]);
    // A repeated decision id is ignored.
    await post(r.token, [dec]);
    expect(
      await deps.db
        .select()
        .from(decisions)
        .where(eq(decisions.runId, r.run.id)),
    ).toHaveLength(1);
  });

  it('applies plan changes: add, edit and remove', async () => {
    const r = await chainRun();
    const esc = uuidv7();
    await post(r.token, [
      opened(esc, 'plan'),
      decision({
        escalationId: esc,
        action: 'adjust_plan',
        planChanges: [
          {
            op: 'edit',
            engineTaskId: '3',
            title: 'Task 3, smaller',
            spec: 'Less',
          },
          {
            op: 'add',
            engineTaskId: '4',
            title: 'Task 4',
            spec: 'New',
            repo: r.runRepo.fullName,
            dependsOn: ['2', '3'],
          },
          {
            op: 'add',
            engineTaskId: '5',
            title: 'Bad repo',
            spec: 'x',
            repo: 'nobody/else',
            dependsOn: [],
          },
          { op: 'remove', engineTaskId: '1' },
        ],
      }),
    ]);
    expect(await taskOf(r.run.id, '3')).toMatchObject({
      title: 'Task 3, smaller',
      spec: 'Less',
      state: 'not_started',
    });
    const added = await taskOf(r.run.id, '4');
    expect(added).toMatchObject({
      seq: 4,
      title: 'Task 4',
      spec: 'New',
      runRepoId: r.runRepo.id,
      state: 'not_started',
    });
    const deps4 = await deps.db
      .select()
      .from(taskDeps)
      .where(eq(taskDeps.taskId, added.id));
    expect(deps4.map((d) => d.dependsOnId).sort()).toEqual(
      [
        (await taskOf(r.run.id, '2')).id,
        (await taskOf(r.run.id, '3')).id,
      ].sort(),
    );
    expect(await taskOf(r.run.id, '5')).toBeUndefined();
    // A merged task isn't dropped.
    expect((await taskOf(r.run.id, '1')).state).toBe('merged');
    expect(await eventTypes(r.run.id)).toEqual(
      expect.arrayContaining(['task.updated', 'decision.made']),
    );
  });

  it('an edit with dependsOn replaces the task’s dependencies', async () => {
    const r = await chainRun();
    const esc = uuidv7();
    await post(r.token, [
      opened(esc, 'plan'),
      decision({
        escalationId: esc,
        action: 'adjust_plan',
        planChanges: [{ op: 'edit', engineTaskId: '3', dependsOn: ['1', '2'] }],
      }),
    ]);
    const t3 = await taskOf(r.run.id, '3');
    expect(t3).toMatchObject({ title: 'Task 3' });
    const deps3 = await deps.db.select().from(taskDeps).where(eq(taskDeps.taskId, t3.id));
    expect(deps3.map((d) => d.dependsOnId).sort()).toEqual(
      [(await taskOf(r.run.id, '1')).id, (await taskOf(r.run.id, '2')).id].sort(),
    );
  });

  it('on a sliced run, puts an added task in the escalated task’s slice', async () => {
    const r = await chainRun();
    // The list without slices is one slice holding every task (slice 1): add a second one.
    const [s1] = await deps.db
      .update(slices)
      .set({ title: 'One', summary: 'One.', state: 'passed' })
      .where(and(eq(slices.runId, r.run.id), eq(slices.seq, 1)))
      .returning();
    const [s2] = await deps.db
      .insert(slices)
      .values({
        runId: r.run.id,
        seq: 2,
        title: 'Two',
        summary: 'Two.',
        state: 'running',
      })
      .returning();
    await deps.db
      .update(tasks)
      .set({ sliceId: s1!.id })
      .where(and(eq(tasks.runId, r.run.id), eq(tasks.engineTaskId, '1')));
    await deps.db
      .update(tasks)
      .set({ sliceId: s2!.id })
      .where(and(eq(tasks.runId, r.run.id), eq(tasks.engineTaskId, '2')));
    const esc = uuidv7();
    await post(r.token, [
      opened(esc, 'plan'),
      decision({
        escalationId: esc,
        action: 'adjust_plan',
        planChanges: [
          {
            op: 'add',
            engineTaskId: '4',
            title: 'Task 4',
            spec: 'New',
            repo: r.runRepo.fullName,
            // Its dependency is in slice 1: the escalated task's slice still wins.
            dependsOn: ['1'],
          },
        ],
      }),
    ]);
    expect((await taskOf(r.run.id, '4')).sliceId).toBe(s2!.id);
  });

  it('drops removed tasks', async () => {
    const r = await chainRun();
    await post(r.token, [
      decision({
        action: 'drop_tasks',
        decidedBy: 'user',
        planChanges: [{ op: 'remove', engineTaskId: '3' }],
      }),
    ]);
    expect((await taskOf(r.run.id, '3')).state).toBe('dropped');
  });

  it('records a waive_cases decision with its action', async () => {
    const r = await chainRun();
    const esc = uuidv7();
    const dec = decision({
      escalationId: esc,
      action: 'waive_cases',
      summary: 'Accepted as it works now.',
    });
    await post(r.token, [opened(esc, 'code'), dec]);
    const [row] = await deps.db
      .select()
      .from(decisions)
      .where(eq(decisions.id, dec.decisionId as string));
    expect(row).toMatchObject({ escalationId: esc, action: 'waive_cases' });
    expect(await escOf(esc)).toMatchObject({ status: 'resolved' });

    const events = await deps.db
      .select()
      .from(runEvents)
      .where(eq(runEvents.runId, r.run.id))
      .orderBy(asc(runEvents.id));
    expect(events.at(-1)).toMatchObject({
      type: 'decision.made',
      data: expect.objectContaining({ action: 'waive_cases' }),
    });

    const detail = await getRunDetail(
      deps,
      r.user.id,
      toApiId('run', r.run.id),
    );
    expect(detail.decisions).toEqual([
      expect.objectContaining({
        taskSeq: 2,
        action: 'waive_cases',
        outcome: 'Accepted as it works now.',
      }),
    ]);
  });

  it('skips a decision for an escalation the run doesn’t have', async () => {
    const r = await chainRun();
    await post(r.token, [decision({ escalationId: uuidv7() })]);
    expect(
      await deps.db
        .select()
        .from(decisions)
        .where(eq(decisions.runId, r.run.id)),
    ).toEqual([]);
  });
});

describe('an escalation the user answers', () => {
  it('asks, blocks the tasks, then records the user’s decision and resolves the escalation', async () => {
    const r = await chainRun();
    const esc = uuidv7();
    const questionId = uuidv7();
    const question = {
      type: 'question_opened',
      questionId,
      kind: 'escalation',
      escalationId: esc,
      parentQuestionId: null,
      blocksEngineTaskIds: ['2', '3'],
      prompt: 'How should task 2 go on?',
      reason: 'The spec and the code disagree.',
      evidence: null,
      options: [
        {
          id: 'a',
          label: 'Continue as planned',
          detail: 'd',
          recommended: true,
        },
        { id: 'b', label: 'Change the plan', detail: 'd', recommended: false },
        { id: 'c', label: 'Drop it', detail: 'd', recommended: false },
      ],
      recommendationReason: 'The spec is clear.',
    };
    const seq = await post(r.token, [opened(esc), question]);
    expect((await escOf(esc))!.status).toBe('asked_user');
    const blocks = await deps.db
      .select()
      .from(questionBlocks)
      .where(eq(questionBlocks.questionId, questionId));
    expect(blocks).toHaveLength(2);

    const apiId = toApiId('run', r.run.id);
    let detail = await getRunDetail(deps, r.user.id, apiId);
    expect(
      detail.tasks.map((t) => [t.seq, t.state, t.blocked, t.waitingOnSeq]),
    ).toEqual([
      [1, 'merged', false, null],
      [2, 'escalated', true, 2],
      [3, 'not_started', true, 2],
    ]);
    expect(detail.decisions).toEqual([
      expect.objectContaining({
        by: 'open',
        taskSeq: 2,
        question: 'The key •••• is rejected.',
        outcome: 'Waiting for your answer',
      }),
    ]);

    // The same batch again (same seq) has no extra effect.
    const before = await eventTypes(r.run.id);
    await post(r.token, [opened(esc), question], seq);
    expect(await eventTypes(r.run.id)).toEqual(before);
    expect(
      await deps.db
        .select()
        .from(questions)
        .where(eq(questions.runId, r.run.id)),
    ).toHaveLength(1);

    await deps.db
      .update(questions)
      .set({
        status: 'answered',
        answerOptionId: 'a',
        answeredVia: 'web',
        answeredAt: deps.clock.now(),
      })
      .where(eq(questions.id, questionId));
    deps.clock.advance(1000);
    await post(r.token, [
      decision({
        decidedBy: 'user',
        escalationId: esc,
        questionId,
        summary: 'Continue task 2 as planned.',
      }),
      { type: 'escalation_resolved', escalationId: esc, outcome: 'resolved' },
      {
        type: 'task_state',
        engineTaskId: '2',
        state: 'running',
        summary: null,
      },
    ]);
    expect(await escOf(esc)).toMatchObject({
      status: 'resolved',
      resolvedAt: deps.clock.now(),
    });
    const [row] = await deps.db
      .select()
      .from(decisions)
      .where(eq(decisions.runId, r.run.id));
    expect(row).toMatchObject({
      decidedBy: 'user',
      questionId,
      escalationId: esc,
    });

    detail = await getRunDetail(deps, r.user.id, apiId);
    expect(detail.tasks.map((t) => [t.seq, t.state, t.blocked])).toEqual([
      [1, 'merged', false],
      [2, 'running', false],
      [3, 'not_started', false],
    ]);
    expect(detail.decisions).toEqual([
      expect.objectContaining({
        by: 'user',
        decidedBy: 'user',
        outcome: 'Continue task 2 as planned.',
      }),
    ]);

    // Resolving again is ignored.
    await post(r.token, [
      { type: 'escalation_resolved', escalationId: esc, outcome: 'dropped' },
    ]);
    expect((await escOf(esc))!.status).toBe('resolved');
  });

  it('marks the escalation dropped', async () => {
    const r = await chainRun();
    const esc = uuidv7();
    await post(r.token, [
      opened(esc),
      { type: 'escalation_resolved', escalationId: esc, outcome: 'dropped' },
    ]);
    expect((await escOf(esc))!.status).toBe('dropped');
  });
});

describe('a review step’s escalation (the engine’s fixer, KAN-121)', () => {
  it('is saved with its node and no task, asks the user, and records the answer', async () => {
    const r = await chainRun();
    const esc = uuidv7();
    const questionId = uuidv7();
    await post(r.token, [
      {
        type: 'escalation_opened',
        escalationId: esc,
        engineTaskId: '@fixer',
        category: 'code',
        reason: 'Two findings contradict the spec.',
        evidence: [],
      },
      {
        type: 'question_opened',
        questionId,
        kind: 'escalation',
        escalationId: esc,
        parentQuestionId: null,
        blocksEngineTaskIds: [],
        prompt: 'The review fixer stopped: Two findings contradict the spec. How should it go on?',
        reason: 'Two findings contradict the spec.',
        evidence: null,
        options: [
          { id: 'continue_as_planned', label: 'Fix the findings', detail: 'd', recommended: true },
          { id: 'leave_findings', label: 'Leave them as they are', detail: 'd', recommended: false },
        ],
        recommendationReason: 'The spec is the best guide we have.',
      },
    ]);

    expect(await escOf(esc)).toMatchObject({
      runId: r.run.id,
      taskId: null,
      node: '@fixer',
      status: 'asked_user',
    });
    // No task changed state.
    expect((await taskOf(r.run.id, '2')).state).toBe('running');

    const [row] = await deps.db
      .select()
      .from(questions)
      .where(eq(questions.id, questionId));
    expect(row).toMatchObject({ status: 'open', escalationId: esc });
    const [view] = await toQuestionViews(deps, deps.db, [row!]);
    expect(view).toMatchObject({ kind: 'escalation', taskSeq: null, blocksTaskSeqs: [] });

    const apiId = toApiId('run', r.run.id);
    let detail = await getRunDetail(deps, r.user.id, apiId);
    expect(detail.decisions).toEqual([
      expect.objectContaining({
        by: 'open',
        taskSeq: null,
        question: 'Two findings contradict the spec.',
        outcome: 'Waiting for your answer',
      }),
    ]);
    expect(detail.tasks.every((t) => !t.blocked || t.seq === 3)).toBe(true);

    await deps.db
      .update(questions)
      .set({
        status: 'answered',
        answerOptionId: 'leave_findings',
        answeredVia: 'web',
        answeredAt: deps.clock.now(),
      })
      .where(eq(questions.id, questionId));
    await post(r.token, [
      decision({
        decidedBy: 'user',
        escalationId: esc,
        questionId,
        summary: 'Left the findings as they are.',
      }),
      { type: 'escalation_resolved', escalationId: esc, outcome: 'resolved' },
    ]);
    expect((await escOf(esc))!.status).toBe('resolved');
    detail = await getRunDetail(deps, r.user.id, apiId);
    expect(detail.decisions).toEqual([
      expect.objectContaining({
        by: 'user',
        taskSeq: null,
        outcome: 'Left the findings as they are.',
      }),
    ]);
    expect(await eventTypes(r.run.id)).toEqual(
      expect.arrayContaining(['escalation.opened', 'escalation.resolved']),
    );
  });

  it('still skips an escalation for a task the run doesn’t have', async () => {
    const r = await chainRun();
    const esc = uuidv7();
    await post(r.token, [{ ...opened(esc), engineTaskId: '9' }]);
    expect(await escOf(esc)).toBeUndefined();
  });
});
