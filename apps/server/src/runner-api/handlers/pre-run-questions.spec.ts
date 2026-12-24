import { randomUUID } from 'node:crypto';
import {
  decisions,
  notifications,
  questions,
  runnerCommands,
  runs,
  tasks,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { seedGrant } from '../../../test/usage.js';
import { buildApp } from '../../app.js';
import {
  answerQuestions,
  APPROVAL_NEEDS_TEXT,
} from '../../modules/questions/service.js';
import { cancelRun } from '../../modules/runs/cancel.js';
import { resumeRun } from '../../modules/runs/resume.js';

/** Setup, clarify and approval questions, and replacing the task list after feedback. */

let deps: TestDeps;
let app: FastifyInstance;
let seq = 0;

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

async function planningRun(opts: { taskApproval?: boolean } = {}) {
  const seeded = await seedRun(deps);
  const { token } = await seedSandbox(deps, seeded.run.id);
  await app.inject({
    method: 'POST',
    url: '/runner/v1/hello',
    headers: { authorization: `Bearer ${token}` },
    payload: { generation: 1 },
  });
  await deps.db
    .update(runs)
    .set({ status: 'planning', taskApproval: opts.taskApproval ?? true })
    .where(eq(runs.id, seeded.run.id));
  return { ...seeded, token };
}

async function send(token: string, events: unknown[]) {
  const res = await app.inject({
    method: 'POST',
    url: '/runner/v1/events',
    headers: { authorization: `Bearer ${token}` },
    payload: { seq: ++seq, events },
  });
  expect(res.statusCode, res.body).toBe(200);
}

const task = (
  engineTaskId: string,
  runRepoId: string,
  dependsOn: string[] = [],
) => ({
  engineTaskId,
  runRepoId,
  title: `Task ${engineTaskId}`,
  spec: `Spec ${engineTaskId}`,
  dependsOn,
});
const planned = (list: unknown[], replaces = false) => ({
  type: 'tasks_planned',
  tasks: list,
  replaces,
});

const question = (kind: string, over: Record<string, unknown> = {}) => ({
  type: 'question_opened',
  questionId: randomUUID(),
  kind,
  escalationId: null,
  parentQuestionId: null,
  prompt:
    kind === 'approval' ? 'Approve the 2 planned tasks?' : 'Which currency?',
  reason: 'Because.',
  evidence: null,
  options:
    kind === 'approval'
      ? [
          { id: 'approve', label: 'Approve', detail: '', recommended: true },
          {
            id: 'feedback',
            label: 'Send feedback',
            detail: '',
            recommended: false,
          },
        ]
      : [
          { id: 'a', label: 'Euro', detail: '', recommended: true },
          { id: 'b', label: 'Dollar', detail: '', recommended: false },
        ],
  recommendationReason: 'Simplest.',
  blocksEngineTaskIds: [],
  ...over,
});

const runOf = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const tasksOf = (runId: string) =>
  deps.db
    .select()
    .from(tasks)
    .where(eq(tasks.runId, runId))
    .orderBy(asc(tasks.seq));
const commandsOf = (runId: string) =>
  deps.db
    .select()
    .from(runnerCommands)
    .where(eq(runnerCommands.runId, runId))
    .orderBy(asc(runnerCommands.createdAt));

describe('pre-run questions', () => {
  it('saves clarify questions with no blocked tasks, leaving the status alone', async () => {
    const r = await planningRun();
    await send(r.token, [question('clarify'), question('clarify')]);
    const rows = await deps.db
      .select()
      .from(questions)
      .where(eq(questions.runId, r.run.id));
    expect(rows.map((q) => q.kind).sort()).toEqual(['clarify', 'clarify']);
    expect((await runOf(r.run.id)).status).toBe('planning');
  });

  it('an approval question moves the run to waiting_for_you', async () => {
    const r = await planningRun();
    await send(r.token, [
      planned([task('1', r.runRepo.id), task('2', r.runRepo.id, ['1'])]),
    ]);
    expect((await runOf(r.run.id)).status).toBe('planning');
    await send(r.token, [question('approval')]);
    expect((await runOf(r.run.id)).status).toBe('waiting_for_you');
  });

  it('approving sends an approval command and moves the run to running', async () => {
    const r = await planningRun();
    const q = question('approval');
    await send(r.token, [planned([task('1', r.runRepo.id)]), q]);
    const [view] = await answerQuestions(
      deps,
      r.user.id,
      [{ questionId: toApiId('q', q.questionId), optionId: 'approve' }],
      'web',
    );
    expect(view).toMatchObject({ kind: 'approval', status: 'answered' });
    expect(
      (await commandsOf(r.run.id)).map((c) => [c.type, c.payload]),
    ).toEqual([
      [
        'approval',
        {
          questionId: q.questionId,
          approved: true,
          feedback: null,
          expired: false,
        },
      ],
    ]);
    expect((await runOf(r.run.id)).status).toBe('running');
  });

  it('feedback sends an approval command with it and moves the run back to planning', async () => {
    const r = await planningRun();
    const q = question('approval');
    await send(r.token, [planned([task('1', r.runRepo.id)]), q]);
    await answerQuestions(
      deps,
      r.user.id,
      [{ questionId: q.questionId, text: 'Add a README task' }],
      'agent',
    );
    expect(
      (await commandsOf(r.run.id)).map((c) => [c.type, c.payload]),
    ).toEqual([
      [
        'approval',
        {
          questionId: q.questionId,
          approved: false,
          feedback: 'Add a README task',
          expired: false,
        },
      ],
    ]);
    expect((await runOf(r.run.id)).status).toBe('planning');
  });

  /** Cancelled and resumed: a second sandbox restored the planning checkpoint. */
  async function resumed(r: Awaited<ReturnType<typeof planningRun>>) {
    await deps.db
      .update(runs)
      .set({ checkpointRef: `runs/${r.run.id}/checkpoint.tar.gz` })
      .where(eq(runs.id, r.run.id));
    const apiId = toApiId('run', r.run.id);
    await cancelRun(deps, r.user.id, apiId);
    expect((await runOf(r.run.id)).status).toBe('cancelled');
    await seedGrant(deps, r.user.id, 36_000_000);
    deps.clock.advance(30 * 60_000);
    // The seeded user's token isn't one the fake GitHub gave out, and a resume checks it.
    const getUser = vi
      .spyOn(deps.github, 'getUser')
      .mockResolvedValue({ id: 1, login: 'seed' });
    await resumeRun(deps, r.user.id, apiId);
    getUser.mockRestore();
    const { token } = await seedSandbox(deps, r.run.id, { generation: 2 });
    await deps.db
      .update(runs)
      .set({ status: 'planning' })
      .where(eq(runs.id, r.run.id));
    return token;
  }
  const questionOf = async (id: string) =>
    (await deps.db.select().from(questions).where(eq(questions.id, id)))[0]!;

  it.each(['clarify', 'approval'])(
    'resumed after a cancel: a %s question asked again with its id opens again, with a new window and notification',
    async (kind) => {
      const r = await planningRun();
      const q = question(kind);
      await send(r.token, [planned([task('1', r.runRepo.id)]), q]);
      const first = await questionOf(q.questionId);
      const token = await resumed(r);
      expect((await questionOf(q.questionId)).status).toBe('withdrawn');

      await send(token, [q]);
      const again = await questionOf(q.questionId);
      const now = deps.clock.now().getTime();
      expect(again.status).toBe('open');
      expect(again.createdAt.getTime()).toBe(now);
      expect(again.expiresAt.getTime() - now).toBe(
        first.expiresAt.getTime() - first.createdAt.getTime(),
      );
      if (kind === 'approval')
        expect((await runOf(r.run.id)).status).toBe('waiting_for_you');

      // A repeated event changes nothing.
      deps.clock.advance(60_000);
      await send(token, [q]);
      expect((await questionOf(q.questionId)).expiresAt).toEqual(again.expiresAt);
      const sent = await deps.db
        .select()
        .from(notifications)
        .where(eq(notifications.questionId, q.questionId));
      expect(sent.map((n) => [n.kind, n.readAt === null]).sort()).toEqual([
        ['input_needed', false],
        ['input_needed', true],
      ]);

      await answerQuestions(
        deps,
        r.user.id,
        [{ questionId: q.questionId, optionId: q.options[0]!.id }],
        'web',
      );
      expect((await commandsOf(r.run.id)).at(-1)!.type).toBe(
        kind === 'approval' ? 'approval' : 'answers',
      );
    },
  );

  it('approved, then cancelled as the runner saved its plan: the resumed main job has nothing to plan, and the run runs', async () => {
    const r = await planningRun();
    const q = question('approval');
    await send(r.token, [planned([task('1', r.runRepo.id)]), q]);
    await answerQuestions(
      deps,
      r.user.id,
      [{ questionId: q.questionId, optionId: 'approve' }],
      'web',
    );
    const token = await resumed(r);
    await send(token, [{ type: 'job_finished' }]);
    expect((await runOf(r.run.id)).status).toBe('running');
  });

  it('a list still waiting for its approval never runs on job_finished', async () => {
    const r = await planningRun();
    await send(r.token, [
      planned([task('1', r.runRepo.id)]),
      { type: 'job_finished' },
    ]);
    expect((await runOf(r.run.id)).status).toBe('planning');
  });

  it('approved, then cancelled before the work began: the resumed run gets the approval and runs', async () => {
    const r = await planningRun();
    const q = question('approval');
    await send(r.token, [planned([task('1', r.runRepo.id)]), q]);
    await answerQuestions(
      deps,
      r.user.id,
      [{ questionId: q.questionId, optionId: 'approve' }],
      'web',
    );
    const token = await resumed(r);

    await send(token, [q]);
    expect((await questionOf(q.questionId)).status).toBe('answered');
    expect((await runOf(r.run.id)).status).toBe('running');
    expect((await commandsOf(r.run.id)).at(-1)).toMatchObject({
      type: 'approval',
      payload: { questionId: q.questionId, approved: true },
    });
  });

  it('refuses feedback without text', async () => {
    const r = await planningRun();
    const q = question('approval');
    await send(r.token, [planned([task('1', r.runRepo.id)]), q]);
    await expect(
      answerQuestions(
        deps,
        r.user.id,
        [{ questionId: q.questionId, optionId: 'feedback' }],
        'web',
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: APPROVAL_NEEDS_TEXT,
    });
    expect((await runOf(r.run.id)).status).toBe('waiting_for_you');
    expect(await commandsOf(r.run.id)).toEqual([]);
  });

  it('a clarify answer is an answers command', async () => {
    const r = await planningRun();
    const q = question('clarify');
    await send(r.token, [q]);
    await answerQuestions(
      deps,
      r.user.id,
      [{ questionId: q.questionId, optionId: 'b' }],
      'web',
    );
    expect((await commandsOf(r.run.id)).map((c) => c.type)).toEqual([
      'answers',
    ]);
  });

  it('replaces the task rows after feedback', async () => {
    const r = await planningRun();
    const q = question('approval');
    await send(r.token, [
      planned([task('1', r.runRepo.id), task('2', r.runRepo.id, ['1'])]),
      q,
    ]);
    await answerQuestions(
      deps,
      r.user.id,
      [{ questionId: q.questionId, text: 'One more' }],
      'web',
    );
    await send(r.token, [
      planned(
        [
          task('1', r.runRepo.id),
          task('2', r.runRepo.id, ['1']),
          task('3', r.runRepo.id, ['1']),
        ],
        true,
      ),
    ]);
    expect(
      (await tasksOf(r.run.id)).map((t) => [t.seq, t.engineTaskId]),
    ).toEqual([
      [1, '1'],
      [2, '2'],
      [3, '3'],
    ]);
    expect((await runOf(r.run.id)).status).toBe('planning');
    await send(r.token, [question('approval')]);
    expect((await runOf(r.run.id)).status).toBe('waiting_for_you');
  });

  it('ignores replaces after a task started', async () => {
    const r = await planningRun();
    await send(r.token, [planned([task('1', r.runRepo.id)])]);
    const [row] = await tasksOf(r.run.id);
    await deps.db
      .update(tasks)
      .set({ state: 'running', startedAt: TEST_START_TIME })
      .where(eq(tasks.id, row!.id));
    await send(r.token, [planned([task('x', r.runRepo.id)], true)]);
    expect((await tasksOf(r.run.id)).map((t) => t.engineTaskId)).toEqual(['1']);
    expect(await runOf(r.run.id)).toMatchObject({
      status: 'planning',
      endReason: null,
    });
  });

  it('records arbiter decisions that answer no escalation; GET /config changes nothing', async () => {
    const r = await planningRun();
    const decisionId = randomUUID();
    await send(r.token, [
      {
        type: 'decision_made',
        decisionId,
        decidedBy: 'user',
        escalationId: null,
        questionId: null,
        action: 'assumption',
        summary: 'Assumed Euro',
        reasoning: 'The PRD is for a European shop.',
        guidance: null,
        planChanges: [],
      },
    ]);
    const rows = await deps.db
      .select()
      .from(decisions)
      .where(eq(decisions.runId, r.run.id));
    expect(rows).toEqual([
      expect.objectContaining({
        id: decisionId,
        decidedBy: 'arbiter',
        questionId: null,
        escalationId: null,
        action: 'assumption',
      }),
    ]);
    const res = await app.inject({
      method: 'GET',
      url: '/runner/v1/config',
      headers: { authorization: `Bearer ${r.token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().repos[0].secrets).toEqual({
      STRIPE_TEST_KEY: expect.any(String),
    });
    expect((await runOf(r.run.id)).status).toBe('planning');
  });
});
