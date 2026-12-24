import { runs } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { deadlineRun } from '../../../test/deadlines.js';
import { hoursRefundOf, refundOf as refundRowOf } from '../../../test/usage.js';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { checkDeadlines } from './service.js';
import {
  SIGN_IN_LINK_MISSING_DETAIL,
  SIGN_IN_TIMEOUT_DETAIL,
} from './sign-in.js';

let deps: TestDeps;
beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});
afterEach(() => deps.clock.set(TEST_START_TIME));

const MIN = 60_000;
const runRow = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const refundOf = (runId: string) => refundRowOf(deps, runId);

describe('sign-in timeout', () => {
  it('ends a run still signing in after sign_in_expires_at, with a sign_in_timeout refund', async () => {
    const { run } = await deadlineRun(deps, 'signing_in');
    await deps.db
      .update(runs)
      .set({ signInExpiresAt: new Date(TEST_START_TIME.getTime() + 30 * MIN) })
      .where(eq(runs.id, run.id));

    deps.clock.set(new Date(TEST_START_TIME.getTime() + 29 * MIN));
    await checkDeadlines(deps);
    expect((await runRow(run.id)).status).toBe('signing_in');

    deps.clock.set(new Date(TEST_START_TIME.getTime() + 30 * MIN));
    await checkDeadlines(deps);
    await checkDeadlines(deps);
    const ended = await runRow(run.id);
    expect(ended).toMatchObject({
      status: 'cancelled',
      endReason: 'sign_in_timeout',
      endDetail: SIGN_IN_TIMEOUT_DETAIL,
    });
    expect(ended.endedAt).toEqual(deps.clock.now());
    expect(await refundOf(run.id)).toMatchObject({
      refundReason: 'sign_in_timeout',
    });
    const hours = await hoursRefundOf(deps, run.id);
    expect(hours.refundedAt).toEqual(deps.clock.now());
    expect(hours.rows.every((r) => r.refundedAt !== null)).toBe(true);
  });

  it('leaves a run that signed in meanwhile alone', async () => {
    const { run } = await deadlineRun(deps, 'signing_in');
    await deps.db
      .update(runs)
      .set({ signInExpiresAt: new Date(TEST_START_TIME.getTime() + 30 * MIN) })
      .where(eq(runs.id, run.id));
    await deps.db
      .update(runs)
      .set({ status: 'setting_up' })
      .where(eq(runs.id, run.id));
    deps.clock.set(new Date(TEST_START_TIME.getTime() + 31 * MIN));
    await checkDeadlines(deps);
    expect((await runRow(run.id)).status).toBe('setting_up');
    expect(await refundOf(run.id)).toBeUndefined();
  });

  it('leaves a run without a link yet (no sign_in_expires_at) to the link deadline', async () => {
    const { run } = await deadlineRun(deps, 'signing_in');
    await deps.db
      .update(runs)
      .set({ signInExpiresAt: null, signInLinkDueAt: null })
      .where(eq(runs.id, run.id));
    deps.clock.set(new Date(TEST_START_TIME.getTime() + 120 * MIN));
    await checkDeadlines(deps);
    expect((await runRow(run.id)).status).toBe('signing_in');
  });
});

describe('sign-in link missing (run-retry PRD §7.11)', () => {
  it('ends a run with no link past sign_in_link_due_at failed / internal_error, refunded', async () => {
    const { run } = await deadlineRun(deps, 'signing_in');
    await deps.db
      .update(runs)
      .set({
        signInUrl: null,
        signInExpiresAt: null,
        signInLinkDueAt: new Date(TEST_START_TIME.getTime() + 10 * MIN),
      })
      .where(eq(runs.id, run.id));

    deps.clock.set(new Date(TEST_START_TIME.getTime() + 9 * MIN));
    await checkDeadlines(deps);
    expect((await runRow(run.id)).status).toBe('signing_in');

    deps.clock.set(new Date(TEST_START_TIME.getTime() + 10 * MIN));
    await checkDeadlines(deps);
    await checkDeadlines(deps);
    const ended = await runRow(run.id);
    expect(ended).toMatchObject({
      status: 'failed',
      endReason: 'internal_error',
      endDetail: `Failed: this was our fault. You weren't charged. ${SIGN_IN_LINK_MISSING_DETAIL}`,
    });
    expect(await refundOf(run.id)).toMatchObject({
      refundReason: 'internal_error',
    });
  });

  it('leaves a run that showed a link alone (its 30-minute window applies)', async () => {
    const { run } = await deadlineRun(deps, 'signing_in');
    await deps.db
      .update(runs)
      .set({
        signInUrl: 'https://claude.ai/oauth/authorize?x=1',
        signInExpiresAt: new Date(TEST_START_TIME.getTime() + 40 * MIN),
        signInLinkDueAt: new Date(TEST_START_TIME.getTime() + 10 * MIN),
      })
      .where(eq(runs.id, run.id));
    deps.clock.set(new Date(TEST_START_TIME.getTime() + 20 * MIN));
    await checkDeadlines(deps);
    expect((await runRow(run.id)).status).toBe('signing_in');
    expect(await refundOf(run.id)).toBeUndefined();
  });
});
