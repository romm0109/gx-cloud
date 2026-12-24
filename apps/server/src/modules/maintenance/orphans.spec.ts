import { runEvents, runs, sandboxes, slices } from '@graph-execution-cloud/db';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { cleanOrphanSandboxes } from './orphans.js';

let deps: TestDeps;

beforeAll(async () => {
  deps = await createTestDeps();
});

afterAll(async () => {
  await deps?.close();
});

beforeEach(() => deps.clock.set(TEST_START_TIME));

const spec = (
  runId: string,
  generation = 1,
  job?: 'main' | 'slice' | 'demo',
  slot?: string,
) => ({
  runId,
  generation,
  ...(job && job !== 'main' ? { job, ...(slot ? { slot } : {}) } : {}),
  env: {},
  allowOut: [],
  maxLifetimeSeconds: 60,
  resources: { cpu: 2048, memoryMb: 4096, diskGb: 20 },
});

/** A sandbox on the (memory) platform. */
const platformSandbox = async (
  runId: string,
  generation = 1,
  job?: 'main' | 'slice' | 'demo',
  slot?: string,
) => (await deps.sandboxes.create(spec(runId, generation, job, slot))).providerId;

/** A sandbox row for `providerId` (on the platform), with the given status. */
async function rowFor(
  runId: string,
  providerId: string,
  opts: Parameters<typeof seedSandbox>[2] = {},
) {
  const { sandbox } = await seedSandbox(deps, runId, opts);
  await deps.db
    .update(sandboxes)
    .set({ providerSandboxId: providerId })
    .where(eq(sandboxes.id, sandbox.id));
  return sandbox;
}

const rowOf = async (id: string) =>
  (await deps.db.select().from(sandboxes).where(eq(sandboxes.id, id)))[0]!;

async function sliceOf(runId: string, seq: number) {
  const [row] = await deps.db
    .insert(slices)
    .values({ runId, seq, title: `S${seq}`, summary: `slice ${seq}`, state: 'running' })
    .returning();
  return row!;
}

const onPlatform = (providerId: string) =>
  deps.fakes.sandboxes.sandboxes.has(providerId);

describe('cleanOrphanSandboxes', () => {
  it('destroys a sandbox no row knows, and one of an ended run; keeps the active run’s and a fresh create', async () => {
    // 1. No row at all.
    const stray = await platformSandbox(randomUUID());

    // 2. An ended run's sandbox, its row still `running`.
    const ended = await seedRun(deps, { status: 'done' });
    const endedId = await platformSandbox(ended.run.id);
    const { sandbox: endedRow } = await seedSandbox(deps, ended.run.id, {
      status: 'running',
    });
    await deps.db
      .update(sandboxes)
      .set({ providerSandboxId: endedId })
      .where(eq(sandboxes.id, endedRow.id));

    // 3. The active run's current sandbox.
    const active = await seedRun(deps, { status: 'running' });
    const activeId = await platformSandbox(active.run.id);
    const { sandbox: activeRow } = await seedSandbox(deps, active.run.id, {
      status: 'running',
    });
    await deps.db
      .update(sandboxes)
      .set({ providerSandboxId: activeId })
      .where(eq(sandboxes.id, activeRow.id));

    // 4. A create in flight: a 2-minute-old `creating` row without the id yet.
    const creating = await seedRun(deps, { status: 'starting' });
    const creatingId = await platformSandbox(creating.run.id);
    await deps.db.insert(sandboxes).values({
      runId: creating.run.id,
      generation: 1,
      provider: 'local',
      runTokenHash: Buffer.from(`hash-${randomUUID()}`),
      status: 'creating',
      createdAt: new Date(TEST_START_TIME.getTime() - 2 * 60_000),
    });

    // 5. The same, but 11 minutes old: the create is no longer in flight.
    const stale = await seedRun(deps, { status: 'starting' });
    const staleId = await platformSandbox(stale.run.id);
    await deps.db.insert(sandboxes).values({
      runId: stale.run.id,
      generation: 1,
      provider: 'local',
      runTokenHash: Buffer.from(`hash-${randomUUID()}`),
      status: 'creating',
      createdAt: new Date(TEST_START_TIME.getTime() - 11 * 60_000),
    });

    // 6. An older generation of the active run.
    const oldGenId = await platformSandbox(active.run.id, 0);

    const result = await cleanOrphanSandboxes(deps);

    expect(onPlatform(stray)).toBe(false);
    expect(onPlatform(endedId)).toBe(false);
    expect(onPlatform(staleId)).toBe(false);
    expect(onPlatform(oldGenId)).toBe(false);
    expect(onPlatform(activeId)).toBe(true);
    expect(onPlatform(creatingId)).toBe(true);
    expect(result.destroyed).toBe(4);

    const [endedAfter] = await deps.db
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.id, endedRow.id));
    expect(endedAfter).toMatchObject({ status: 'destroyed' });
    expect(endedAfter!.destroyedAt).not.toBeNull();
    const [activeAfter] = await deps.db
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.id, activeRow.id));
    expect(activeAfter!.status).toBe('running');
    // The run rows are untouched.
    expect(
      (await deps.db.select().from(runs).where(eq(runs.id, active.run.id)))[0]!
        .status,
    ).toBe('running');
  });

  it('with nothing on the platform does nothing', async () => {
    for (const id of [...deps.fakes.sandboxes.sandboxes.keys()])
      deps.fakes.sandboxes.lose(id);
    expect(await cleanOrphanSandboxes(deps)).toEqual({ destroyed: 0, kept: 0 });
  });

  it('keeps a continued run’s first slice and demo sandboxes (g1) next to its main g2', async () => {
    const r = await seedRun(deps, { status: 'running' });
    const s2 = await sliceOf(r.run.id, 2);
    const s3 = await sliceOf(r.run.id, 3);
    const mainId = await platformSandbox(r.run.id, 2);
    const sliceId = await platformSandbox(r.run.id, 1, 'slice', s3.id);
    const demoId = await platformSandbox(r.run.id, 1, 'demo', s2.id);
    await rowFor(r.run.id, mainId, { status: 'running', generation: 2 });
    await rowFor(r.run.id, sliceId, { status: 'running', job: 'slice', sliceId: s3.id });
    await rowFor(r.run.id, demoId, { status: 'running', job: 'demo', sliceId: s2.id, restarts: 0 });

    await cleanOrphanSandboxes(deps);

    expect([mainId, sliceId, demoId].map(onPlatform)).toEqual([true, true, true]);
  });

  it('destroys an older generation of a slice and keeps the newest', async () => {
    const r = await seedRun(deps, { status: 'running' });
    const s1 = await sliceOf(r.run.id, 1);
    const g1 = await platformSandbox(r.run.id, 1, 'slice', s1.id);
    const g2 = await platformSandbox(r.run.id, 2, 'slice', s1.id);
    await rowFor(r.run.id, g1, { status: 'destroyed', job: 'slice', sliceId: s1.id });
    await rowFor(r.run.id, g2, { status: 'running', job: 'slice', sliceId: s1.id, generation: 2 });

    await cleanOrphanSandboxes(deps);

    expect(onPlatform(g1)).toBe(false);
    expect(onPlatform(g2)).toBe(true);
  });

  it('destroys an older main generation still listed', async () => {
    const r = await seedRun(deps, { status: 'running' });
    const g1 = await platformSandbox(r.run.id, 1);
    const g2 = await platformSandbox(r.run.id, 2);
    await rowFor(r.run.id, g1, { status: 'running' });
    await rowFor(r.run.id, g2, { status: 'running', generation: 2 });

    await cleanOrphanSandboxes(deps);

    expect(onPlatform(g1)).toBe(false);
    expect(onPlatform(g2)).toBe(true);
  });

  it('destroys an ended run’s sandbox and says why', async () => {
    const r = await seedRun(deps, { status: 'done' });
    const id = await platformSandbox(r.run.id);
    const row = await rowFor(r.run.id, id, { status: 'running' });

    await cleanOrphanSandboxes(deps);

    expect(onPlatform(id)).toBe(false);
    expect(await rowOf(row.id)).toMatchObject({
      status: 'destroyed',
      destroyReason: 'orphan_sweep',
    });
    // An ended run: no `sandbox.lost` event.
    const events = await deps.db
      .select()
      .from(runEvents)
      .where(and(eq(runEvents.runId, r.run.id), eq(runEvents.type, 'sandbox.lost')));
    expect(events).toEqual([]);
  });

  it('keeps an in-flight slice g1 create while main g2 is live', async () => {
    const r = await seedRun(deps, { status: 'running' });
    const s1 = await sliceOf(r.run.id, 1);
    const mainId = await platformSandbox(r.run.id, 2);
    await rowFor(r.run.id, mainId, { status: 'running', generation: 2 });
    const creatingId = await platformSandbox(r.run.id, 1, 'slice', s1.id);
    await deps.db.insert(sandboxes).values({
      runId: r.run.id,
      generation: 1,
      job: 'slice',
      sliceId: s1.id,
      provider: 'local',
      runTokenHash: Buffer.from(`hash-${randomUUID()}`),
      status: 'creating',
      createdAt: new Date(TEST_START_TIME.getTime() - 2 * 60_000),
    });
    // A main g1 create is not in flight: only the slice's row is.
    const strayMain = await platformSandbox(r.run.id, 1);

    await cleanOrphanSandboxes(deps);

    expect(onPlatform(creatingId)).toBe(true);
    expect(onPlatform(mainId)).toBe(true);
    expect(onPlatform(strayMain)).toBe(false);
  });

  it('a live row of a live run that is swept writes sandbox.lost and a warning', async () => {
    const r = await seedRun(deps, { status: 'running' });
    const s1 = await sliceOf(r.run.id, 1);
    // The newest slice sandbox's row points at another id: the listed g1 is an older one that is still `running`.
    const g1 = await platformSandbox(r.run.id, 1, 'slice', s1.id);
    const row = await rowFor(r.run.id, g1, { status: 'running', job: 'slice', sliceId: s1.id });
    await seedSandbox(deps, r.run.id, {
      status: 'creating',
      job: 'slice',
      sliceId: s1.id,
      generation: 2,
    });
    const warn = vi.spyOn(deps.logger, 'warn');
    try {
      await cleanOrphanSandboxes(deps);
      expect(onPlatform(g1)).toBe(false);
      expect(await rowOf(row.id)).toMatchObject({
        status: 'destroyed',
        destroyReason: 'orphan_sweep',
      });
      const events = await deps.db
        .select()
        .from(runEvents)
        .where(and(eq(runEvents.runId, r.run.id), eq(runEvents.type, 'sandbox.lost')));
      expect(events.map((e) => e.data)).toEqual([
        { generation: 1, job: 'slice', sliceSeq: 1, reason: 'orphan_sweep' },
      ]);
      expect(
        warn.mock.calls.some(
          ([o, msg]) =>
            msg === 'clean_orphan_sandboxes: destroyed a live sandbox of a live run' &&
            (o as { sandboxId?: string }).sandboxId === row.id,
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});
