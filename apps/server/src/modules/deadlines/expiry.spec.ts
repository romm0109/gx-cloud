import {
  decisions,
  questions,
  runEvents,
  runnerCommands,
  runs,
  tasks,
} from '@graph-execution-cloud/db';
import { asc, eq } from 'drizzle-orm';
import { refundOf as refundRowOf } from '../../../test/usage.js';
import {
  deadlineRun,
  escalationRow,
  openQuestionRow,
} from '../../../test/deadlines.js';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { answerQuestions } from '../questions/service.js';
import { expiry } from './expiry.js';
import { checkDeadlines } from './service.js';

let deps: TestDeps;
beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});
afterEach(() => deps.clock.set(TEST_START_TIME));

const HOUR = 3600_000;
const afterWindow = () =>
  deps.clock.set(new Date(TEST_START_TIME.getTime() + 3 * HOUR));
const runRow = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const qRow = async (id: string) =>
  (await deps.db.select().from(questions).where(eq(questions.id, id)))[0]!;
const taskRow = async (id: string) =>
  (await deps.db.select().from(tasks).where(eq(tasks.id, id)))[0]!;
const commandsOf = (runId: string) =>
  deps.db
    .select()
    .from(runnerCommands)
    .where(eq(runnerCommands.runId, runId))
    .orderBy(asc(runnerCommands.createdAt));
const refundOf = (runId: string) => refundRowOf(deps, runId);
describe('question expiry', () => {
  it('an escalation question gets its recommended option, drops nothing and leaves the run running', async () => {
    const { run, addTask } = await deadlineRun(deps, 'running');
    const t1 = await addTask({ state: 'running', startedAt: TEST_START_TIME });
    const t2 = await addTask();
    const esc = await escalationRow(deps, run.id, t1.id);
    const q = await openQuestionRow(deps, run.id, {
      kind: 'escalation',
      escalationId: esc.id,
      blocks: [t2.id],
    });

    deps.clock.set(new Date(TEST_START_TIME.getTime() + 3 * HOUR - 1));
    await checkDeadlines(deps);
    expect((await qRow(q.id)).status).toBe('open');

    afterWindow();
    await checkDeadlines(deps);
    await checkDeadlines(deps);

    expect((await qRow(q.id)).status).toBe('expired');
    expect((await taskRow(t1.id)).state).not.toBe('dropped');
    expect((await taskRow(t2.id)).state).not.toBe('dropped');
    const run2 = await runRow(run.id);
    expect(run2.status).toBe('running');
    expect(run2.endedAt).toBeNull();
    expect(await refundOf(run.id)).toBeUndefined();

    const cmds = await commandsOf(run.id);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toMatchObject({
      type: 'answers',
      payload: {
        answers: [
          {
            questionId: q.id,
            optionId: 'redis',
            text: null,
            expired: false,
            byExpiry: true,
          },
        ],
      },
    });
    const events = await deps.db
      .select()
      .from(runEvents)
      .where(eq(runEvents.runId, run.id));
    expect(events.filter((x) => x.type === 'question.expired')).toHaveLength(1);

    // The recommended option is recorded as a decision by the arbiter.
    const decs = await deps.db
      .select()
      .from(decisions)
      .where(eq(decisions.runId, run.id));
    expect(decs).toHaveLength(1);
    expect(decs[0]).toMatchObject({
      escalationId: esc.id,
      questionId: q.id,
      decidedBy: 'arbiter',
      reasoning: 'No answer in 24 hours.',
    });
  });

  it('a clarify question gets its recommended option and the run goes on', async () => {
    const { run } = await deadlineRun(deps, 'planning');
    const q = await openQuestionRow(deps, run.id, { kind: 'clarify' });
    afterWindow();
    await checkDeadlines(deps);
    await checkDeadlines(deps);
    expect((await qRow(q.id)).status).toBe('expired');
    expect((await runRow(run.id)).status).toBe('planning');
    expect(await refundOf(run.id)).toBeUndefined();
    expect((await commandsOf(run.id))[0]).toMatchObject({
      type: 'answers',
      payload: { answers: [{ optionId: 'redis', expired: false }] },
    });
  });

  it('an approval question ends the run with approval_expired', async () => {
    const { run } = await deadlineRun(deps, 'waiting_for_you');
    await openQuestionRow(deps, run.id, { kind: 'approval' });
    afterWindow();
    await checkDeadlines(deps);
    expect(await runRow(run.id)).toMatchObject({
      status: 'cancelled',
      endReason: 'approval_expired',
    });
    expect((await refundOf(run.id))!.refundReason).toBe('approval_expired');
  });

  it('an answer that lands first wins', async () => {
    const { run, user } = await deadlineRun(deps, 'planning');
    const q = await openQuestionRow(deps, run.id);
    deps.clock.set(new Date(TEST_START_TIME.getTime() + 3 * HOUR - 1000));
    // `due` already listed it (as if the clock moved on), but the answer committed first.
    const dueIds = await expiry.due(
      deps.db,
      new Date(TEST_START_TIME.getTime() + 3 * HOUR),
    );
    expect(dueIds).toContain(q.id);
    await answerQuestions(
      deps,
      user.id,
      [{ questionId: q.id, optionId: 'redis' }],
      'web',
    );
    afterWindow();
    await expiry.handle(deps, q.id, deps.clock.now());
    expect((await qRow(q.id)).status).toBe('answered');
    expect((await runRow(run.id)).status).toBe('planning');
    expect(await refundOf(run.id)).toBeUndefined();
  });
});
