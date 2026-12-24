import { runs, sandboxRequests, sandboxes, slices } from '@graph-execution-cloud/db';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { deadlineRun } from '../../../test/deadlines.js';
import { createTestDeps, TEST_START_TIME, type TestDeps } from '../../../test/helpers.js';
import { seedSandbox, withTx } from '../../../test/runs.js';
import {
  cancelPendingRequests,
  grantSandboxesJob,
  queuePosition,
  requestSandbox,
  slicesWaitingForSandbox,
  type SandboxRequestKind,
} from './admission.js';
import { getRunSummary } from '../runs/service.js';
import { destroySandbox, type SandboxJobPayload } from './jobs.js';

let deps: TestDeps;

beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});

/** Each test starts with no sandbox and no request anywhere: the cap counts across all runs. */
beforeEach(async () => {
  deps.clock.set(TEST_START_TIME);
  deps.config.MAX_SANDBOXES = 3;
  deps.config.SANDBOX_NEW_RUN_HEADROOM = 0;
  await deps.db
    .update(sandboxes)
    .set({ status: 'destroyed', destroyedAt: deps.clock.now() })
    .where(inArray(sandboxes.status, ['creating', 'running', 'paused']));
  await deps.db.delete(sandboxRequests);
  await deps.pool.query(
    `delete from graphile_worker._private_jobs j using graphile_worker._private_tasks t
     where t.id = j.task_id and t.identifier in ('create_sandbox', 'grant_sandboxes')`,
  );
});
afterAll(() => {
  if (deps) deps.config.MAX_SANDBOXES = 0;
});

const MIN = 60_000;

const createKeys = async () =>
  (
    await deps.pool.query<{ key: string }>(
      `select key from graphile_worker.jobs where task_identifier = 'create_sandbox' order by id`,
    )
  ).rows.map((r) => r.key);

const grantQueued = async () =>
  (
    await deps.pool.query(
      `select 1 from graphile_worker.jobs where task_identifier = 'grant_sandboxes'`,
    )
  ).rowCount;

const rowsOf = (runId: string) =>
  deps.db.select().from(sandboxes).where(eq(sandboxes.runId, runId));

const pendingOf = (runId: string) =>
  deps.db
    .select()
    .from(sandboxRequests)
    .where(
      and(
        eq(sandboxRequests.runId, runId),
        isNull(sandboxRequests.grantedAt),
        isNull(sandboxRequests.cancelledAt),
      ),
    );

/** `n` live sandboxes of throwaway runs, filling `n` slots of the cap. */
async function fill(n: number) {
  const boxes = [];
  for (let i = 0; i < n; i++) {
    const r = await deadlineRun(deps, 'running');
    boxes.push((await seedSandbox(deps, r.run.id, { status: 'running' })).sandbox);
  }
  return boxes;
}

const keyOf = (p: SandboxJobPayload) =>
  `create_sandbox:${p.runId}:${p.job ?? 'main'}:${p.sliceId ?? null}:${p.generation}`;

const ask = (kind: SandboxRequestKind, payload: SandboxJobPayload) =>
  withTx(deps.db, (tx) => requestSandbox(tx, deps, kind, payload, { jobKey: keyOf(payload) }));

/** A new run's first main sandbox. */
async function newRun() {
  const r = await deadlineRun(deps, 'starting');
  return { runId: r.run.id, generation: 1 } satisfies SandboxJobPayload;
}

/** A started run's slice sandbox. */
async function sliceOfRun() {
  const r = await deadlineRun(deps, 'running');
  const [slice] = await deps.db
    .insert(slices)
    .values({ runId: r.run.id, seq: 1, title: 'S1', summary: 's', state: 'pending' })
    .returning();
  return {
    runId: r.run.id,
    generation: 1,
    job: 'slice',
    sliceId: slice!.id,
  } satisfies SandboxJobPayload;
}

describe('requestSandbox (the sandbox cap, R5)', () => {
  it('under the cap: admitted at once, its row creating and its create job queued', async () => {
    const p = await newRun();
    expect(await ask('new_run', p)).toEqual({ admitted: true });
    const [row] = await rowsOf(p.runId);
    expect(row).toMatchObject({ status: 'creating', generation: 1, job: 'main', restarts: 0 });
    expect(row!.createdAt).toEqual(deps.clock.now());
    expect(await createKeys()).toEqual([keyOf(p)]);
    expect(await pendingOf(p.runId)).toEqual([]);
  });

  it('at the cap: waits with no row and no job, then is granted once a sandbox is destroyed', async () => {
    const [first] = await fill(3);
    const p = await newRun();
    expect(await ask('new_run', p)).toEqual({ admitted: false });
    expect(await rowsOf(p.runId)).toEqual([]);
    expect(await createKeys()).toEqual([]);
    expect(await pendingOf(p.runId)).toHaveLength(1);

    await destroySandbox(
      { runId: first!.runId, generation: 1, sandboxId: first!.id, reason: 'job_finished' },
      deps,
    );
    expect(await grantQueued()).toBe(1);
    await grantSandboxesJob({}, deps);
    expect(await rowsOf(p.runId)).toMatchObject([{ status: 'creating', generation: 1 }]);
    expect(await createKeys()).toEqual([keyOf(p)]);
    expect(await pendingOf(p.runId)).toEqual([]);
  });

  it('asked again while waiting: one request', async () => {
    await fill(3);
    const p = await newRun();
    await ask('new_run', p);
    expect(await ask('new_run', p)).toEqual({ admitted: false });
    expect(await pendingOf(p.runId)).toHaveLength(1);
  });

  it('a slice asked after a new run is granted first; recovery before both; oldest first within a priority', async () => {
    const boxes = await fill(3);
    const run1 = await newRun();
    await ask('new_run', run1);
    deps.clock.advance(MIN);
    const slice1 = await sliceOfRun();
    await ask('started', slice1);
    deps.clock.advance(MIN);
    const slice2 = await sliceOfRun();
    await ask('started', slice2);
    deps.clock.advance(MIN);
    const recovery = await deadlineRun(deps, 'recovering');
    const rec = { runId: recovery.run.id, generation: 2 } satisfies SandboxJobPayload;
    await seedSandbox(deps, rec.runId, { status: 'lost' });
    await ask('recovery', rec);
    expect(await createKeys()).toEqual([]);

    const order: string[] = [];
    for (const box of boxes) {
      await deps.db
        .update(sandboxes)
        .set({ status: 'destroyed', destroyedAt: deps.clock.now() })
        .where(eq(sandboxes.id, box.id));
      await grantSandboxesJob({}, deps);
      order.push(...(await createKeys()).filter((k) => !order.includes(k)));
    }
    expect(order).toEqual([keyOf(rec), keyOf(slice1), keyOf(slice2)]);
    expect(await pendingOf(run1.runId)).toHaveLength(1);
    // The recovery's row inherits the lost sandbox's restart count, plus one.
    expect((await rowsOf(rec.runId)).find((s) => s.generation === 2)).toMatchObject({
      status: 'creating',
      restarts: 1,
    });
  });

  it('headroom: with one slot free a new run waits while a slice is admitted', async () => {
    deps.config.SANDBOX_NEW_RUN_HEADROOM = 2;
    await fill(2);
    const run1 = await newRun();
    expect(await ask('new_run', run1)).toEqual({ admitted: false });
    const slice = await sliceOfRun();
    expect(await ask('started', slice)).toEqual({ admitted: true });
    expect(await pendingOf(run1.runId)).toHaveLength(1);
    expect(await createKeys()).toEqual([keyOf(slice)]);
  });

  it('a request of an ended run is cancelled instead of granted', async () => {
    const [box] = await fill(3);
    const p = await newRun();
    await ask('new_run', p);
    await deps.db.update(runs).set({ status: 'cancelled' }).where(eq(runs.id, p.runId));
    await deps.db.update(sandboxes).set({ status: 'destroyed' }).where(eq(sandboxes.id, box!.id));
    await grantSandboxesJob({}, deps);
    const [req] = await deps.db
      .select()
      .from(sandboxRequests)
      .where(eq(sandboxRequests.runId, p.runId));
    expect(req).toMatchObject({ grantedAt: null, cancelledAt: deps.clock.now() });
    expect(await rowsOf(p.runId)).toEqual([]);
  });

  it('a slice request whose slice was skipped meanwhile is cancelled instead of granted', async () => {
    const [box] = await fill(3);
    const s = await sliceOfRun();
    expect(await ask('started', s)).toEqual({ admitted: false });
    await deps.db.update(slices).set({ state: 'skipped' }).where(eq(slices.id, s.sliceId));
    await deps.db.update(sandboxes).set({ status: 'destroyed' }).where(eq(sandboxes.id, box!.id));
    await grantSandboxesJob({}, deps);
    const [req] = await deps.db
      .select()
      .from(sandboxRequests)
      .where(eq(sandboxRequests.runId, s.runId));
    expect(req).toMatchObject({ grantedAt: null, cancelledAt: deps.clock.now() });
    expect(await rowsOf(s.runId)).toEqual([]);
  });

  it('a started run waiting for a slot: the grant moves step_started_at on by the wait', async () => {
    const [box] = await fill(3);
    const r = await deadlineRun(deps, 'recovering');
    const started = deps.clock.now();
    await deps.db.update(runs).set({ stepStartedAt: started }).where(eq(runs.id, r.run.id));
    deps.clock.advance(5 * MIN);
    const p = { runId: r.run.id, generation: 2 } satisfies SandboxJobPayload;
    expect(await ask('recovery', p)).toEqual({ admitted: false });
    deps.clock.advance(30 * MIN);
    await deps.db.update(sandboxes).set({ status: 'destroyed' }).where(eq(sandboxes.id, box!.id));
    await grantSandboxesJob({}, deps);
    const [run] = await deps.db.select().from(runs).where(eq(runs.id, r.run.id));
    // 5 minutes of the step had passed before the wait; the 30 minutes of waiting don't count.
    expect(run!.stepStartedAt).toEqual(new Date(deps.clock.now().getTime() - 5 * MIN));
  });

  it('two concurrent requests with one slot free create exactly one sandbox', async () => {
    await fill(2);
    const a = await newRun();
    const b = await newRun();
    const results = await Promise.all([ask('new_run', a), ask('new_run', b)]);
    expect(results.map((r) => r.admitted).sort()).toEqual([false, true]);
    const rows = await deps.db
      .select()
      .from(sandboxes)
      .where(inArray(sandboxes.runId, [a.runId, b.runId]));
    expect(rows).toHaveLength(1);
    expect(await createKeys()).toHaveLength(1);
  });

  describe('login relays (main sandboxes of Claude subscription runs)', () => {
    /** The main sandbox of a Claude subscription run, asked for by a start or a resume. */
    async function relay() {
      const p = await newRun();
      await deps.db
        .update(runs)
        .set({ provider: 'claude', accessMode: 'subscription' })
        .where(eq(runs.id, p.runId));
      return p;
    }

    it.each(['new_run', 'started', 'recovery'] as const)(
      'never take the last slot (%s), and the requests behind a waiting one go on',
      async (kind) => {
        deps.config.MAX_SANDBOXES = 2;
        const first = await relay();
        expect(await ask('started', first)).toEqual({ admitted: true });
        const second = await relay();
        expect(await ask(kind, second)).toEqual({ admitted: false });

        // The slot goes to a slice of a started run, or to a run that needs no relay.
        deps.clock.advance(MIN);
        const slice = await sliceOfRun();
        expect(await ask('started', slice)).toEqual({ admitted: true });
        await deps.db
          .update(sandboxes)
          .set({ status: 'destroyed' })
          .where(eq(sandboxes.runId, slice.runId));
        const apiKey = await newRun();
        expect(await ask('new_run', apiKey)).toEqual({ admitted: true });
        expect(await pendingOf(second.runId)).toHaveLength(1);

        // The first relay's run ends: the waiting one starts.
        await deps.db
          .update(sandboxes)
          .set({ status: 'destroyed' })
          .where(eq(sandboxes.runId, first.runId));
        await grantSandboxesJob({}, deps);
        expect(await pendingOf(second.runId)).toEqual([]);
        expect(await rowsOf(second.runId)).toMatchObject([{ status: 'creating', job: 'main' }]);
      },
    );

    it('MAX_SANDBOXES=1: one still starts', async () => {
      deps.config.MAX_SANDBOXES = 1;
      expect(await ask('new_run', await relay())).toEqual({ admitted: true });
    });

    it('MAX_SANDBOXES=0: no limit', async () => {
      deps.config.MAX_SANDBOXES = 0;
      expect(await ask('new_run', await relay())).toEqual({ admitted: true });
      expect(await ask('new_run', await relay())).toEqual({ admitted: true });
    });
  });

  it('MAX_SANDBOXES=0: never queues', async () => {
    deps.config.MAX_SANDBOXES = 0;
    deps.config.SANDBOX_NEW_RUN_HEADROOM = 2;
    await fill(5);
    const p = await newRun();
    expect(await ask('new_run', p)).toEqual({ admitted: true });
    const s = await sliceOfRun();
    expect(await ask('started', s)).toEqual({ admitted: true });
    expect(await createKeys()).toEqual([keyOf(p), keyOf(s)]);
  });
});

describe('the queued run (R5)', () => {
  /** A new run waiting in the queue: `queued`, its main request pending. */
  async function queuedRun() {
    const r = await deadlineRun(deps, 'queued');
    const p = { runId: r.run.id, generation: 1 } satisfies SandboxJobPayload;
    expect(await ask('new_run', p)).toEqual({ admitted: false });
    return p;
  }
  const statusOf = async (runId: string) =>
    (await deps.db.select().from(runs).where(eq(runs.id, runId)))[0]!;

  it('queuePosition: 1 + the pending requests granted before it, a slice request ahead of new runs', async () => {
    await fill(3);
    const run1 = await queuedRun();
    deps.clock.advance(MIN);
    const run2 = await queuedRun();
    deps.clock.advance(MIN);
    expect(await queuePosition(deps.db, run1.runId)).toBe(1);
    expect(await queuePosition(deps.db, run2.runId)).toBe(2);

    // A slice of a started run asks later but goes first (priority 1).
    const slice = await sliceOfRun();
    await ask('started', slice);
    expect(await queuePosition(deps.db, run1.runId)).toBe(2);
    expect(await queuePosition(deps.db, run2.runId)).toBe(3);
    // A slice request has no main request of its own: no position.
    expect(await queuePosition(deps.db, slice.runId)).toBeNull();
    expect(await slicesWaitingForSandbox(deps.db, slice.runId)).toEqual(
      new Set([slice.sliceId]),
    );

    // A cancelled request is out of the line.
    await withTx(deps.db, (tx) => cancelPendingRequests(tx, deps, slice.runId));
    expect(await slicesWaitingForSandbox(deps.db, slice.runId)).toEqual(new Set());
    expect(await queuePosition(deps.db, run1.runId)).toBe(1);
    expect(await queuePosition(deps.db, run2.runId)).toBe(2);
  });

  it('the grant moves a queued run to starting, with step_started_at at the grant time', async () => {
    const [box] = await fill(3);
    const p = await queuedRun();
    expect(await statusOf(p.runId)).toMatchObject({ status: 'queued' });
    // The run list's summary carries the place too (F2).
    expect((await getRunSummary(deps, p.runId))?.queuePosition).toBe(1);
    deps.clock.advance(7 * MIN);
    await deps.db
      .update(sandboxes)
      .set({ status: 'destroyed', destroyedAt: deps.clock.now() })
      .where(eq(sandboxes.id, box!.id));
    await grantSandboxesJob({}, deps);
    expect(await statusOf(p.runId)).toMatchObject({
      status: 'starting',
      stepStartedAt: deps.clock.now(),
    });
    expect(await rowsOf(p.runId)).toMatchObject([{ status: 'creating', job: 'main' }]);
    expect(await queuePosition(deps.db, p.runId)).toBeNull();
  });

  it('a starting run (a resume) granted later stays starting', async () => {
    const [box] = await fill(3);
    const p = await newRun();
    await ask('new_run', p);
    await deps.db.update(sandboxes).set({ status: 'destroyed' }).where(eq(sandboxes.id, box!.id));
    await grantSandboxesJob({}, deps);
    expect((await statusOf(p.runId)).status).toBe('starting');
    expect(await rowsOf(p.runId)).toHaveLength(1);
  });
});
