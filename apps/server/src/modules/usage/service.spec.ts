import { runs, tasks, withTx } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun } from '../../../test/runs.js';
import {
  hoursRefundOf,
  isHoursRefunded,
  refundOf,
  seedHours,
} from '../../../test/usage.js';
import { endRun, getRunSummary } from '../runs/service.js';
import { isRefunded, refundHours } from './service.js';

describe('isRefunded (R1)', () => {
  type Args = Parameters<typeof isRefunded>[0];
  const r = (a: Partial<Args> & Pick<Args, 'status'>) =>
    isRefunded({ endReason: null, endKind: 'none', mergedTasks: 0, ...a });

  it.each([
    ['failed', { status: 'failed', endReason: 'setup_failed', endKind: 'user' }, true],
    ['failed, ours', { status: 'failed', endReason: 'internal_error', endKind: 'ours' }, true],
    ['cancelled, no merged task', { status: 'cancelled', endReason: 'user_cancelled' }, true],
    ['cancelled with merged work', { status: 'cancelled', endReason: 'user_cancelled', mergedTasks: 2 }, false],
    ['ai_unavailable, no merged task', { status: 'cancelled', endReason: 'ai_unavailable' }, true],
    ['ai_unavailable with merged work', { status: 'cancelled', endReason: 'ai_unavailable', mergedTasks: 2 }, false],
    ['sign_in_timeout', { status: 'cancelled', endReason: 'sign_in_timeout', mergedTasks: 1 }, true],
    ['approval_expired', { status: 'cancelled', endReason: 'approval_expired' }, true],
    ['github_revoked', { status: 'cancelled', endReason: 'github_revoked', mergedTasks: 3 }, true],
    ['partial + ours', { status: 'partial', endReason: 'internal_error', endKind: 'ours', mergedTasks: 1 }, true],
    ['partial, work', { status: 'partial', endKind: 'work', mergedTasks: 1 }, false],
    ['partial, compute_limit', { status: 'partial', endReason: 'compute_limit', endKind: 'none', mergedTasks: 1 }, false],
    ['done', { status: 'done', mergedTasks: 2 }, false],
  ] as [string, Args, boolean][])('%s → %s', (_n, args, expected) => {
    expect(r(args)).toBe(expected);
  });
});

describe('refunds of the working hours', () => {
  let deps: TestDeps;
  beforeAll(async () => {
    deps = await createTestDeps();
  });
  afterAll(async () => {
    await deps?.close();
  });
  beforeEach(() => deps.clock.set(TEST_START_TIME));

  const HOUR = 3600_000;
  /** A run with an hour of working time recorded on `day`. */
  async function chargedRun(day: string, status: 'running' | 'opening_prs' = 'running') {
    const s = await seedRun(deps, { status });
    await seedHours(deps, s.run, HOUR, day);
    return s;
  }

  it('a failed run of ours has every usage_days row refunded, once, and the summary says refunded', async () => {
    const s = await chargedRun('2026-11-19');
    await seedHours(deps, s.run, 2 * HOUR, '2026-11-20');
    deps.clock.set(new Date('2026-11-20T00:30:00Z'));
    const end = () =>
      withTx(deps.db, (tx) =>
        endRun(tx, deps, s.run.id, {
          status: 'failed',
          endReason: 'internal_error',
          patch: { endKind: 'ours' },
        }),
      );
    expect(await end()).toEqual({ changed: true, refunded: true });
    const refundedAt = deps.clock.now();
    deps.clock.set(new Date('2026-11-20T01:00:00Z'));
    expect(await end()).toEqual({ changed: false, refunded: false });

    const { refundedAt: runRefundedAt, rows } = await hoursRefundOf(deps, s.run.id);
    expect(runRefundedAt).toEqual(refundedAt);
    expect(rows).toHaveLength(2);
    for (const row of rows)
      expect(row).toMatchObject({ refundReason: 'internal_error', refundedAt });
    expect((await getRunSummary(deps, s.run.id))!.refunded).toBe(true);
  });

  it('a failed setup (kind user) is refunded with reason setup_failed (R4.7)', async () => {
    const s = await chargedRun('2026-11-19');
    expect(
      await withTx(deps.db, (tx) =>
        endRun(tx, deps, s.run.id, {
          status: 'failed',
          endReason: 'setup_failed',
          detailContext: { setupCommand: 'pnpm build', logTail: 'tsc: error' },
          patch: { endKind: 'user' },
        }),
      ),
    ).toEqual({ changed: true, refunded: true });
    const { refundedAt, rows } = await hoursRefundOf(deps, s.run.id);
    expect(refundedAt).toEqual(deps.clock.now());
    expect(rows).toEqual([
      expect.objectContaining({ refundReason: 'setup_failed', refundedAt: deps.clock.now() }),
    ]);
    expect((await getRunSummary(deps, s.run.id))!.refunded).toBe(true);
    const [row] = await deps.db.select().from(runs).where(eq(runs.id, s.run.id));
    expect(row!.endDetail).toBe(
      "Your repo doesn't install or build here: `pnpm build` failed. Add `.gx/setup.json` with working commands. You weren't charged.\ntsc: error",
    );
  });

  it('is never given twice', async () => {
    const s = await chargedRun('2026-11-19');
    const now = deps.clock.now();
    expect(
      await withTx(deps.db, (tx) => refundHours(tx, s.run, 'ours', now)),
    ).toBe(true);
    expect(
      await withTx(deps.db, (tx) =>
        refundHours(tx, s.run, 'sign_in_timeout', now),
      ),
    ).toBe(false);
    const { rows } = await hoursRefundOf(deps, s.run.id);
    expect(rows.map((r) => r.refundReason)).toEqual(['ours']);
  });

  it('refunds a run with no recorded hours too', async () => {
    const s = await seedRun(deps, { status: 'running' });
    expect(
      await withTx(deps.db, (tx) =>
        refundHours(tx, s.run, 'ours', deps.clock.now()),
      ),
    ).toBe(true);
    expect(await isHoursRefunded(deps, s.run.id)).toBe(true);
  });

  it('endRun refunds a cancel only when no task merged, and fills the end detail', async () => {
    const a = await chargedRun('2026-11-19');
    await withTx(deps.db, (tx) =>
      endRun(tx, deps, a.run.id, {
        status: 'cancelled',
        endReason: 'user_cancelled',
      }),
    );
    const [aRow] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, a.run.id));
    expect(aRow!.endDetail).toBe('You cancelled this run.');
    expect(await isHoursRefunded(deps, a.run.id)).toBe(true);

    const b = await chargedRun('2026-11-19');
    await deps.db.insert(tasks).values({
      runId: b.run.id,
      runRepoId: b.runRepo.id,
      seq: 1,
      engineTaskId: 't1',
      title: 'T1',
      spec: 's',
      provider: 'claude',
      state: 'merged',
      startedAt: deps.clock.now(),
    });
    await withTx(deps.db, (tx) =>
      endRun(tx, deps, b.run.id, {
        status: 'cancelled',
        endReason: 'user_cancelled',
      }),
    );
    const [bRow] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, b.run.id));
    expect(bRow!.endDetail).toBe('You cancelled this run.');
    expect(await refundOf(deps, b.run.id)).toBeUndefined();
    expect((await getRunSummary(deps, b.run.id))!.refunded).toBe(false);
  });

  it('endRun at the compute limit sets end kind and cause, and charges', async () => {
    const s = await chargedRun('2026-11-19', 'opening_prs');
    await deps.db.insert(tasks).values({
      runId: s.run.id,
      runRepoId: s.runRepo.id,
      seq: 1,
      engineTaskId: 't1',
      title: 'T1',
      spec: 's',
      provider: 'claude',
      state: 'merged',
      startedAt: deps.clock.now(),
    });
    const res = await withTx(deps.db, (tx) =>
      endRun(tx, deps, s.run.id, {
        status: 'partial',
        endReason: 'compute_limit',
      }),
    );
    expect(res).toEqual({ changed: true, refunded: false });
    const [row] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, s.run.id));
    expect(row!.endKind).toBe('work');
    expect(row!.endCause).toMatch(/working hours ran out/);
    expect(row!.endCause).toBe(row!.endDetail);
  });
});
