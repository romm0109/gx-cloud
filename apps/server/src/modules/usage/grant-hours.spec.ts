import { hourGrants, notifications, runs, users } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import { createTestDeps, TEST_START_TIME, type TestDeps } from '../../../test/helpers.js';
import { seedRun } from '../../../test/runs.js';
import { grantHours, UnknownUserError } from './grant-hours.js';

let deps: TestDeps;
beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});
beforeEach(() => deps.clock.set(TEST_START_TIME));

const H = 3_600_000;

/** A user with no grants and no balance, optionally with an out_of_hours run that can be resumed. */
async function setup(outOfHours: boolean) {
  const seeded = await seedRun(deps);
  const userId = seeded.user.id;
  await deps.db.delete(hourGrants).where(eq(hourGrants.userId, userId));
  await deps.db.update(users).set({ balanceSince: null }).where(eq(users.id, userId));
  if (outOfHours)
    await deps.db
      .update(runs)
      .set({
        status: 'cancelled',
        endReason: 'out_of_hours',
        endedAt: new Date(TEST_START_TIME.getTime() - H),
        checkpointRef: 'ckpt',
      })
      .where(eq(runs.id, seeded.run.id));
  return seeded;
}

const notificationsOf = (userId: string) =>
  deps.db.select().from(notifications).where(eq(notifications.userId, userId));

describe('grantHours', () => {
  it('refuses an unknown email', async () => {
    const err = await grantHours(deps, { email: 'nobody@test.dev', hours: 5 }).catch((e) => e);
    expect(err).toBeInstanceOf(UnknownUserError);
    expect(err.message).toBe('No user with the email nobody@test.dev.');
  });

  it('adds hours, starts the balance, lists the resumable run and notifies once', async () => {
    const { user, run } = await setup(true);
    const res = await grantHours(deps, { email: user.email, hours: 5, reason: 'asked by email' });

    const grants = await deps.db.select().from(hourGrants).where(eq(hourGrants.userId, user.id));
    expect(grants).toMatchObject([{ kind: 'admin', ms: 5 * H, reason: 'asked by email' }]);
    const [u] = await deps.db.select().from(users).where(eq(users.id, user.id));
    expect(u!.balanceSince).toEqual(TEST_START_TIME);

    const apiId = toApiId('run', run.id);
    const until = new Date(TEST_START_TIME.getTime() - H + 30 * 24 * H).toISOString();
    expect(res.text.split('\n')).toEqual([
      `Added 5 h to ${user.email}. Balance: 5 h left.`,
      `${apiId} Seeded run · resumable until ${until}`,
    ]);
    const notes = await notificationsOf(user.id);
    expect(notes).toMatchObject([
      {
        kind: 'hours_added',
        text: '5 h added. You can resume Seeded run now.',
        href: `/runs/${apiId}`,
        dedupeKey: `hours_added:${res.grantId}`,
      },
    ]);
  });

  it('removes hours without a notification', async () => {
    const { user } = await setup(true);
    await grantHours(deps, { email: user.email, hours: 10 });
    const res = await grantHours(deps, { email: user.email, hours: -5 });
    expect(res.text.split('\n')[0]).toBe(`Removed 5 h from ${user.email}. Balance: 5 h left.`);
    expect(await notificationsOf(user.id)).toHaveLength(1);
  });

  it('sends nothing without a resumable run', async () => {
    const { user } = await setup(false);
    const res = await grantHours(deps, { email: user.email, hours: 5 });
    expect(res.text).toBe(`Added 5 h to ${user.email}. Balance: 5 h left.`);
    expect(await notificationsOf(user.id)).toHaveLength(0);
  });
});
