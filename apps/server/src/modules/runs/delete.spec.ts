import {
  runs,
  sandboxes,
  tasks,
  usageDays,
  usageLedger,
  withTx,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedFullRun, storedKeys } from '../../../test/purge-fixtures.js';
import { buildApp } from '../../app.js';
import { destroySandbox } from '../sandboxes/jobs.js';
import { addGrant, balanceOf } from '../usage/balance.js';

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

/** A run with everything it can own, moved to a logged-in user. */
async function ownedRun(status: (typeof runs.$inferInsert)['status']) {
  const u = await signUpAndLogIn(app, deps);
  const r = await seedFullRun(deps, {
    status,
    endedAt: status === 'running' ? null : TEST_START_TIME,
  });
  await deps.db
    .update(runs)
    .set({ userId: u.userId })
    .where(eq(runs.id, r.run.id));
  await deps.db
    .update(usageLedger)
    .set({ userId: u.userId })
    .where(eq(usageLedger.runId, r.run.id));
  return { ...u, ...r, apiId: toApiId('run', r.run.id) };
}

const del = (cookie: string, apiId: string) =>
  app.inject({
    method: 'DELETE',
    url: `/api/v1/runs/${apiId}`,
    headers: { cookie },
  });

describe('DELETE /api/v1/runs/:runId', () => {
  it('204: the run and what it owns are gone, the ledger charge stays with run_id null', async () => {
    const r = await ownedRun('done');
    const [charge] = await deps.db
      .select()
      .from(usageLedger)
      .where(eq(usageLedger.runId, r.run.id));

    const res = await del(r.cookie, r.apiId);
    expect(res.statusCode).toBe(204);

    expect(
      await deps.db.select().from(runs).where(eq(runs.id, r.run.id)),
    ).toHaveLength(0);
    expect(
      await deps.db.select().from(tasks).where(eq(tasks.runId, r.run.id)),
    ).toHaveLength(0);
    const [kept] = await deps.db
      .select()
      .from(usageLedger)
      .where(eq(usageLedger.id, charge!.id));
    expect(kept).toMatchObject({
      runId: null,
      entry: 'charge',
      userId: r.userId,
    });
    expect(await storedKeys(deps.store, r.run.id)).toEqual([]);

    const again = await del(r.cookie, r.apiId);
    expect(again.statusCode).toBe(404);
  });

  describe('hours', () => {
    const H = 3_600_000;

    /** A 10 h grant (starts the balance), then 2 h of working time on the run, recorded after it. */
    async function withUsage(
      r: Awaited<ReturnType<typeof ownedRun>>,
      refunded = false,
    ) {
      await withTx(deps.db, (tx) =>
        addGrant(tx, r.userId, { kind: 'admin', ms: 10 * H }, TEST_START_TIME),
      );
      const recordedAt = new Date(TEST_START_TIME.getTime() + 60_000);
      await deps.db.insert(usageDays).values({
        userId: r.userId,
        runId: r.run.id,
        day: recordedAt.toISOString().slice(0, 10),
        ms: 2 * H,
        createdAt: recordedAt,
        updatedAt: recordedAt,
        ...(refunded
          ? { refundReason: 'sign_in_timeout', refundedAt: recordedAt }
          : {}),
      });
      return recordedAt;
    }

    it("a finished run's used hours stay used after it is deleted", async () => {
      const r = await ownedRun('done');
      const recordedAt = await withUsage(r);
      const now = new Date(recordedAt.getTime() + 60_000);
      const before = await balanceOf(deps.db, r.userId, now);
      expect(before.usedMs).toBe(2 * H);

      expect((await del(r.cookie, r.apiId)).statusCode).toBe(204);

      expect(await balanceOf(deps.db, r.userId, now)).toEqual(before);
      const kept = await deps.db
        .select({ runId: usageDays.runId, ms: usageDays.ms })
        .from(usageDays)
        .where(eq(usageDays.userId, r.userId));
      expect(kept).toEqual([{ runId: null, ms: 2 * H }]);

      deps.clock.set(now);
      const usage = await app.inject({
        method: 'GET',
        url: '/api/v1/usage/entries',
        headers: { cookie: r.cookie },
      });
      expect(usage.statusCode).toBe(200);
      expect(usage.json().entries).toEqual([
        expect.objectContaining({
          runId: null,
          runTitle: null,
          ms: 2 * H,
          refunded: false,
        }),
      ]);
    });

    it("a refunded run's hours stay refunded after it is deleted", async () => {
      const r = await ownedRun('failed');
      const recordedAt = await withUsage(r, true);
      const now = new Date(recordedAt.getTime() + 60_000);
      const before = await balanceOf(deps.db, r.userId, now);
      expect(before.usedMs).toBe(0);

      expect((await del(r.cookie, r.apiId)).statusCode).toBe(204);

      expect(await balanceOf(deps.db, r.userId, now)).toEqual(before);
      const kept = await deps.db
        .select({ runId: usageDays.runId, refundedAt: usageDays.refundedAt })
        .from(usageDays)
        .where(eq(usageDays.userId, r.userId));
      expect(kept).toEqual([{ runId: null, refundedAt: recordedAt }]);
    });
  });

  it('a sandbox not yet destroyed is still destroyed after the delete', async () => {
    const r = await ownedRun('cancelled');
    const { providerId } = await deps.sandboxes.create({
      runId: r.run.id,
      generation: 2,
      env: {},
      allowOut: [],
      maxLifetimeSeconds: 60,
      resources: { cpu: 2048, memoryMb: 4096, diskGb: 20 },
    });
    await deps.db.insert(sandboxes).values({
      runId: r.run.id,
      generation: 2,
      provider: 'local',
      runTokenHash: Buffer.from(`h-${providerId}`),
      status: 'running',
      providerSandboxId: providerId,
    });
    expect((await del(r.cookie, r.apiId)).statusCode).toBe(204);
    const { rows } = await deps.pool.query(
      `select j.payload from graphile_worker._private_jobs j
       join graphile_worker._private_tasks t on t.id = j.task_id
       where t.identifier = 'destroy_sandbox' and j.payload->>'runId' = $1`,
      [r.run.id],
    );
    expect(rows.map((x) => x.payload)).toEqual([
      {
        runId: r.run.id,
        generation: 2,
        sandboxId: expect.any(String),
        providerId,
        reason: 'run_deleted',
      },
    ]);
    await destroySandbox(rows[0].payload, deps);
    expect(deps.fakes.sandboxes.sandboxes.has(providerId)).toBe(false);
  });

  it('an active run → 409 run_active', async () => {
    const r = await ownedRun('running');
    const res = await del(r.cookie, r.apiId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('run_active');
    expect(
      await deps.db.select().from(runs).where(eq(runs.id, r.run.id)),
    ).toHaveLength(1);
  });

  it('another user’s run, or a malformed id → 404 run_not_found', async () => {
    const r = await ownedRun('done');
    const other = await signUpAndLogIn(app, deps);
    const res = await del(other.cookie, r.apiId);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('run_not_found');
    expect(
      await deps.db.select().from(runs).where(eq(runs.id, r.run.id)),
    ).toHaveLength(1);
    expect((await del(other.cookie, 'run_nope')).statusCode).toBe(404);
  });

  it('needs a login', async () => {
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/v1/runs/run_x',
    });
    expect(res.statusCode).toBe(401);
  });
});
