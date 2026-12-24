import {
  githubConnections,
  hourGrants,
  runs,
  trialClaims,
  usageDays,
  users,
  withTx,
} from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun } from '../../../test/runs.js';
import { addGrant, balanceOf, claimTrial } from './balance.js';

let deps: TestDeps;
let counter = 0;
beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});
beforeEach(() => deps.clock.set(TEST_START_TIME));

const HOUR = 3_600_000;
const T0 = TEST_START_TIME;
const after = (ms: number) => new Date(T0.getTime() + ms);

async function newUser() {
  const [u] = await deps.db
    .insert(users)
    .values({
      email: `bal-${++counter}-${Math.random().toString(36).slice(2)}@test.dev`,
      passwordHash: 'x',
    })
    .returning();
  return u!.id;
}

const claim = (userId: string, gh: number, now = T0) =>
  withTx(deps.db, (tx) => claimTrial(tx, deps, userId, gh, now));
const balance = (userId: string, now = T0) => balanceOf(deps.db, userId, now);

async function usageRow(
  userId: string,
  runId: string,
  day: string,
  ms: number,
  createdAt: Date,
  refunded = false,
) {
  await deps.db.insert(usageDays).values({
    userId,
    runId,
    day,
    ms,
    createdAt,
    ...(refunded ? { refundedAt: createdAt, refundReason: 'ours' } : {}),
  });
}

describe('balanceOf', () => {
  it('has nothing without a grant', async () => {
    const userId = await newUser();
    expect(await balance(userId)).toMatchObject({
      grantedMs: 0,
      usedMs: 0,
      leftMs: 0,
      trial: 'none',
      latestGrantId: null,
      onlyTrial: false,
    });
  });

  it('a trial grant gives 10 hours and an active trial', async () => {
    const userId = await newUser();
    expect(await claim(userId, 9001)).toBe('granted');
    const b = await balance(userId);
    expect(b).toMatchObject({
      grantedMs: 36_000_000,
      leftMs: 36_000_000,
      trial: 'active',
      onlyTrial: true,
    });
    expect(b.latestGrantId).toBeTruthy();
    const [u] = await deps.db.select().from(users).where(eq(users.id, userId));
    expect(u!.balanceSince?.toISOString()).toBe(T0.toISOString());
  });

  it('counts usage rows created at or after balance_since, not earlier or refunded ones', async () => {
    const userId = await newUser();
    const { run } = await seedRun(deps, {});
    const runs2 = await Promise.all([seedRun(deps, {}), seedRun(deps, {}), seedRun(deps, {})]);
    await claim(userId, 9002);
    await usageRow(userId, run.id, '2026-01-01', HOUR, after(-1000));
    await usageRow(userId, runs2[0]!.run.id, '2026-01-02', 2 * HOUR, T0);
    await usageRow(userId, runs2[1]!.run.id, '2026-01-03', HOUR, after(HOUR));
    await usageRow(userId, runs2[2]!.run.id, '2026-01-04', 5 * HOUR, after(HOUR), true);
    const b = await balance(userId, after(2 * HOUR));
    expect(b.usedMs).toBe(3 * HOUR);
    expect(b.leftMs).toBe(7 * HOUR);
  });

  it('a live stretch counts from max(countingSince, balance_since)', async () => {
    const userId = await newUser();
    const { run } = await seedRun(deps, {});
    await deps.db
      .update(runs)
      .set({ userId, status: 'running', computeCountingSince: after(-5 * HOUR) })
      .where(eq(runs.id, run.id));
    await claim(userId, 9003);
    expect((await balance(userId, after(HOUR))).usedMs).toBe(HOUR);
    await deps.db
      .update(runs)
      .set({ computeCountingSince: after(30 * 60_000) })
      .where(eq(runs.id, run.id));
    expect((await balance(userId, after(HOUR))).usedMs).toBe(30 * 60_000);
  });

  it('an admin negative grant lowers grantedMs', async () => {
    const userId = await newUser();
    await claim(userId, 9004);
    await withTx(deps.db, (tx) =>
      addGrant(tx, userId, { kind: 'admin', ms: -HOUR, reason: 'fix' }, T0),
    );
    const b = await balance(userId);
    expect(b.grantedMs).toBe(9 * HOUR);
    expect(b.onlyTrial).toBe(false);
  });

  it('trial is used_elsewhere when the claim belongs to another or a deleted user', async () => {
    const owner = await newUser();
    const other = await newUser();
    await claim(owner, 9005);
    await deps.db.insert(githubConnections).values({
      userId: other,
      githubUserId: 9005,
      githubLogin: 'x',
      ciphertext: Buffer.from('x'),
      encryptionKeyVersion: 1,
      scopes: [],
    });
    expect((await balance(other)).trial).toBe('used_elsewhere');
    await deps.db.delete(users).where(eq(users.id, owner));
    const [c] = await deps.db.select().from(trialClaims).where(eq(trialClaims.githubUserId, 9005));
    expect(c!.userId).toBeNull();
    expect((await balance(other)).trial).toBe('used_elsewhere');
  });
});

describe('claimTrial', () => {
  it('refuses a second user, also after the first is deleted', async () => {
    const [a, b, c] = [await newUser(), await newUser(), await newUser()];
    expect(await claim(a, 9010)).toBe('granted');
    expect(await claim(b, 9010)).toBe('already_claimed');
    expect(await deps.db.select().from(hourGrants).where(eq(hourGrants.userId, b))).toHaveLength(0);
    expect((await balance(b)).grantedMs).toBe(0);
    await deps.db.delete(users).where(eq(users.id, a));
    expect(await claim(c, 9010)).toBe('already_claimed');
    expect(await deps.db.select().from(hourGrants).where(eq(hourGrants.userId, c))).toHaveLength(0);
  });
});
