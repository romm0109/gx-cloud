import {
  notificationDeliveries,
  notifications,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, eq } from 'drizzle-orm';
import { deadlineRun, openQuestionRow } from '../../../test/deadlines.js';
import {
  createTestDeps,
  runJobsUntilIdle,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { checkDeadlines } from './service.js';

let deps: TestDeps;
beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});
afterEach(() => deps.clock.set(TEST_START_TIME));

const MIN = 60_000;
const at = (ms: number) =>
  deps.clock.set(new Date(TEST_START_TIME.getTime() + ms));
const remindersOf = (questionId: string) =>
  deps.db
    .select()
    .from(notifications)
    .where(
      and(
        eq(notifications.questionId, questionId),
        eq(notifications.kind, 'reminder'),
      ),
    )
    .orderBy(notifications.dedupeKey);

describe('reminders', () => {
  it('with a 3-hour window, sends the first at 1 h and the second at 2 h 30, each once', async () => {
    const { run, user } = await deadlineRun(deps);
    const q = await openQuestionRow(deps, run.id);

    at(59 * MIN);
    await checkDeadlines(deps);
    expect(await remindersOf(q.id)).toHaveLength(0);

    at(60 * MIN);
    const first = await checkDeadlines(deps);
    expect(first.reminders).toMatchObject({ due: 1, handled: 1, failed: 0 });
    let rows = await remindersOf(q.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      dedupeKey: `reminder:${q.id}:1`,
      userId: user.id,
      text: "Seeded run: 2 h left to answer 'Which cache?'.",
      href: `/runs/${toApiId('run', run.id)}/questions/${toApiId('q', q.id)}`,
    });

    at(61 * MIN);
    const again = await checkDeadlines(deps);
    expect(again.reminders!.due).toBe(0);
    expect(await remindersOf(q.id)).toHaveLength(1);

    at(150 * MIN);
    await checkDeadlines(deps);
    await checkDeadlines(deps);
    rows = await remindersOf(q.id);
    expect(rows.map((r) => r.dedupeKey)).toEqual([
      `reminder:${q.id}:1`,
      `reminder:${q.id}:2`,
    ]);
    expect(rows[1]!.text).toBe(
      "Seeded run: 30 min left to answer 'Which cache?'.",
    );

    // Every channel the preferences allow: email, dashboard and push by default.
    const deliveries = await deps.db
      .select({ channel: notificationDeliveries.channel })
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.notificationId, rows[0]!.id));
    expect(deliveries.map((d) => d.channel)).toContain('email');
    deps.fakes.email.clear();
    await runJobsUntilIdle(deps);
    const toUser = deps.fakes.email.sent.filter((m) => m.to === user.email);
    expect(toUser).toHaveLength(2);
  });

  it('sends only the second when both are due at once', async () => {
    const { run } = await deadlineRun(deps);
    const q = await openQuestionRow(deps, run.id);
    at(155 * MIN);
    await checkDeadlines(deps);
    await checkDeadlines(deps);
    expect((await remindersOf(q.id)).map((r) => r.dedupeKey)).toEqual([
      `reminder:${q.id}:2`,
    ]);
  });

  it('sends only the first when the window is 30 minutes or less', async () => {
    const { run } = await deadlineRun(deps);
    const q = await openQuestionRow(deps, run.id, { windowMs: 30 * MIN });
    at(10 * MIN);
    await checkDeadlines(deps);
    at(25 * MIN);
    await checkDeadlines(deps);
    expect((await remindersOf(q.id)).map((r) => r.dedupeKey)).toEqual([
      `reminder:${q.id}:1`,
    ]);
  });

  it('sends nothing for an answered question', async () => {
    const { run } = await deadlineRun(deps);
    const q = await openQuestionRow(deps, run.id, { status: 'answered' });
    at(60 * MIN);
    await checkDeadlines(deps);
    expect(await remindersOf(q.id)).toHaveLength(0);
  });
});
