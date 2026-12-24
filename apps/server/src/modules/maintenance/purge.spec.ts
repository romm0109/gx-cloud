import {
  agentCalls,
  decisions,
  notifications,
  questions,
  runEvents,
  runMerges,
  runnerCommands,
  runRepos,
  runs,
  sandboxes,
  slices,
  taskAttempts,
  tasks,
  usageLedger,
} from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedFullRun, storedKeys } from '../../../test/purge-fixtures.js';
import { purgeOldData } from './purge.js';

let deps: TestDeps;
const DAY = 24 * 3600 * 1000;

beforeAll(async () => {
  deps = await createTestDeps();
});

afterAll(async () => {
  await deps?.close();
});

beforeEach(() => deps.clock.set(TEST_START_TIME));

const daysAgo = (d: number) => new Date(TEST_START_TIME.getTime() - d * DAY);
const count = async (
  table:
    | typeof tasks
    | typeof questions
    | typeof runEvents
    | typeof decisions
    | typeof runnerCommands
    | typeof sandboxes
    | typeof notifications
    | typeof agentCalls
    | typeof runMerges
    | typeof taskAttempts,
  runId: string,
) => (await deps.db.select().from(table).where(eq(table.runId, runId))).length;

describe('purgeOldData', () => {
  it('a run ended 31 days ago keeps its status, dates and PR links; the rest is gone', async () => {
    const old = await seedFullRun(deps, {
      status: 'done',
      endedAt: daysAgo(31),
    });
    const recent = await seedFullRun(deps, {
      status: 'partial',
      endedAt: daysAgo(29),
    });
    const active = await seedFullRun(deps, {
      status: 'running',
      endedAt: null,
    });

    const result = await purgeOldData(deps);
    expect(result.runs).toBe(1);

    const [run] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, old.run.id));
    expect(run).toMatchObject({
      status: 'done',
      prdText: '',
      checkpointRef: null,
      signInUrl: null,
    });
    expect(run!.endedAt!.toISOString()).toBe(daysAgo(31).toISOString());
    expect(run!.createdAt).toBeInstanceOf(Date);
    expect(run!.purgedAt!.toISOString()).toBe(TEST_START_TIME.toISOString());
    const [rr] = await deps.db
      .select()
      .from(runRepos)
      .where(eq(runRepos.runId, old.run.id));
    expect(rr).toMatchObject({
      prNumber: 7,
      prUrl: `https://github.com/${old.repo.fullName}/pull/7`,
    });

    for (const t of [
      tasks,
      questions,
      runEvents,
      decisions,
      runnerCommands,
      sandboxes,
      notifications,
      agentCalls,
      runMerges,
      taskAttempts,
    ] as const) {
      expect(await count(t, old.run.id)).toBe(0);
    }
    expect(await storedKeys(deps.store, old.run.id)).toEqual([]);
    // The ledger keeps its link: the run row still exists.
    const [charge] = await deps.db
      .select()
      .from(usageLedger)
      .where(eq(usageLedger.runId, old.run.id));
    expect(charge).toBeDefined();

    // 29 days ago and still active: untouched.
    for (const r of [recent, active]) {
      const [row] = await deps.db
        .select()
        .from(runs)
        .where(eq(runs.id, r.run.id));
      expect(row!.purgedAt).toBeNull();
      expect(row!.prdText).not.toBe('');
      expect(await count(tasks, r.run.id)).toBe(1);
      expect(await count(questions, r.run.id)).toBe(1);
      expect(await count(agentCalls, r.run.id)).toBe(1);
      expect(await count(runMerges, r.run.id)).toBe(1);
      expect(await count(taskAttempts, r.run.id)).toBe(1);
      expect(await count(runEvents, r.run.id)).toBeGreaterThan(0);
      // An ended run's checkpoint goes; the other objects stay until 30 days.
      expect((await storedKeys(deps.store, r.run.id)).length).toBe(
        r === recent ? 1 : 2,
      );
    }

    // Purging again changes nothing.
    expect((await purgeOldData(deps)).runs).toBe(0);
  });

  it('deletes the checkpoint of an ended run, a cancelled run’s only after 7 days', async () => {
    const done = await seedFullRun(deps, { status: 'done', endedAt: daysAgo(1) });
    const fresh = await seedFullRun(deps, { status: 'cancelled', endedAt: daysAgo(3) });
    const stale = await seedFullRun(deps, { status: 'cancelled', endedAt: daysAgo(8) });
    const running = await seedFullRun(deps, { status: 'running', endedAt: null });
    await purgeOldData(deps);
    const has = async (id: string) =>
      (await storedKeys(deps.store, id)).some((k) => k.endsWith('checkpoint.tar.gz'));
    expect(await has(done.run.id)).toBe(false);
    expect(await has(stale.run.id)).toBe(false);
    expect(await has(fresh.run.id)).toBe(true);
    expect(await has(running.run.id)).toBe(true);
    const [row] = await deps.db.select().from(runs).where(eq(runs.id, fresh.run.id));
    expect(row!.checkpointRef).not.toBeNull();
  });

  it('deletes a cancelled run’s slice checkpoints only after 7 days: kept at 3 days, gone at 8', async () => {
    const withSlice = async (endedAt: Date) => {
      const r = await seedFullRun(deps, { status: 'cancelled', endedAt });
      const key = `runs/${r.run.id}/slices/1/checkpoint.tar.gz`;
      await deps.store.put(key, Buffer.from('tar'));
      const [slice] = await deps.db
        .insert(slices)
        .values({ runId: r.run.id, seq: 1, title: 'S1', summary: 's', checkpointRef: key })
        .returning();
      return { key, sliceId: slice!.id };
    };
    const fresh = await withSlice(daysAgo(3));
    const stale = await withSlice(daysAgo(8));
    await purgeOldData(deps);
    const refOf = async (id: string) =>
      (await deps.db.select().from(slices).where(eq(slices.id, id)))[0]!.checkpointRef;
    expect(await deps.store.get(fresh.key)).not.toBeNull();
    expect(await refOf(fresh.sliceId)).toBe(fresh.key);
    expect(await deps.store.get(stale.key)).toBeNull();
    expect(await refOf(stale.sliceId)).toBeNull();
  });

  it('deletes notifications older than 30 days, any run or none', async () => {
    const r = await seedFullRun(deps, { status: 'running', endedAt: null });
    const [oldNote] = await deps.db
      .insert(notifications)
      .values({
        userId: r.user.id,
        kind: 'pr_ready',
        dedupeKey: 'old',
        text: 'old',
        href: '/',
        inDashboard: true,
        createdAt: daysAgo(31),
      })
      .returning();
    const [newNote] = await deps.db
      .insert(notifications)
      .values({
        userId: r.user.id,
        kind: 'pr_ready',
        dedupeKey: 'new',
        text: 'new',
        href: '/',
        inDashboard: true,
        createdAt: daysAgo(29),
      })
      .returning();

    await purgeOldData(deps);

    expect(
      await deps.db
        .select()
        .from(notifications)
        .where(eq(notifications.id, oldNote!.id)),
    ).toHaveLength(0);
    expect(
      await deps.db
        .select()
        .from(notifications)
        .where(eq(notifications.id, newNote!.id)),
    ).toHaveLength(1);
  });
});
