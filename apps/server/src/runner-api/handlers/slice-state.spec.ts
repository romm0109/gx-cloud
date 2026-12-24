import { runEvents, runRepos, sliceRepos, slices } from '@graph-execution-cloud/db';
import { and, asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { buildApp } from '../../app.js';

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

let seq = 0;
async function send(token: string, events: unknown[]) {
  const res = await app.inject({
    method: 'POST',
    url: '/runner/v1/events',
    headers: { authorization: `Bearer ${token}` },
    payload: { seq: ++seq, events },
  });
  expect(res.statusCode, res.body).toBe(200);
}

const GRAPH = {
  nodes: [{ id: '1', title: 'Add login', status: 'running' }],
  edges: [],
};

/** A started run with slices 1 (root) and 2 (on 1), each with a slice repo. */
async function slicedRun() {
  const seeded = await seedRun(deps);
  const { token } = await seedSandbox(deps, seeded.run.id);
  await app.inject({
    method: 'POST',
    url: '/runner/v1/hello',
    headers: { authorization: `Bearer ${token}` },
    payload: { generation: 1 },
  });
  const [s1] = await deps.db
    .insert(slices)
    .values({ runId: seeded.run.id, seq: 1, title: 'A', summary: 'a' })
    .returning();
  const [s2] = await deps.db
    .insert(slices)
    .values({ runId: seeded.run.id, seq: 2, title: 'B', summary: 'b', parentSliceId: s1!.id })
    .returning();
  for (const [s, n] of [[s1!, 1], [s2!, 2]] as const)
    await deps.db.insert(sliceRepos).values({
      sliceId: s.id,
      runRepoId: seeded.runRepo.id,
      headBranch: `gx/run-s${n}`,
      baseRef: n === 1 ? 'main' : 'gx/run-s1',
    });
  return { ...seeded, token, s1: s1!, s2: s2! };
}

const sliceOf = async (id: string) =>
  (await deps.db.select().from(slices).where(eq(slices.id, id)))[0]!;
const sliceRepoOf = async (sliceId: string) =>
  (await deps.db.select().from(sliceRepos).where(eq(sliceRepos.sliceId, sliceId)))[0]!;

describe('slice_state', () => {
  it('updates the slice’s state, stores the reason on its slice repos and records a run event', async () => {
    const r = await slicedRun();
    deps.clock.set(new Date(TEST_START_TIME.getTime() + 60_000));
    await send(r.token, [
      { type: 'slice_state', sliceSeq: 1, state: 'running' },
      { type: 'slice_state', sliceSeq: 1, state: 'failed', reason: 'Test case TP-1 failed: x' },
      { type: 'slice_state', sliceSeq: 2, state: 'skipped', reason: "Slice 1 didn't finish." },
    ]);
    const s1 = await sliceOf(r.s1.id);
    expect(s1.state).toBe('failed');
    expect(s1.updatedAt.getTime()).toBe(TEST_START_TIME.getTime() + 60_000);
    expect((await sliceRepoOf(r.s1.id)).notDoneReason).toBe('Test case TP-1 failed: x');
    expect(s1.failureReason).toBe('Test case TP-1 failed: x');
    expect((await sliceOf(r.s2.id)).state).toBe('skipped');
    expect((await sliceOf(r.s2.id)).failureReason).toBe("Slice 1 didn't finish.");
    expect((await sliceRepoOf(r.s2.id)).notDoneReason).toBe("Slice 1 didn't finish.");
    const events = await deps.db
      .select()
      .from(runEvents)
      .where(and(eq(runEvents.runId, r.run.id), eq(runEvents.type, 'slice.state')))
      .orderBy(asc(runEvents.id));
    expect(events.map((e) => e.data)).toEqual([
      { sliceSeq: 1, from: 'pending', to: 'running' },
      { sliceSeq: 1, from: 'running', to: 'failed', reason: 'Test case TP-1 failed: x' },
      { sliceSeq: 2, from: 'pending', to: 'skipped', reason: "Slice 1 didn't finish." },
    ]);

    // Running again (a continuation or a recovery) clears the reason.
    await send(r.token, [{ type: 'slice_state', sliceSeq: 1, state: 'running' }]);
    expect((await sliceRepoOf(r.s1.id)).notDoneReason).toBeNull();
    expect((await sliceOf(r.s1.id)).failureReason).toBeNull();
  });

  it('skips a slice the run doesn’t have', async () => {
    const r = await slicedRun();
    await send(r.token, [{ type: 'slice_state', sliceSeq: 9, state: 'running' }]);
    expect((await sliceOf(r.s1.id)).state).toBe('pending');
  });
});

describe('engine_graph with sliceSeq', () => {
  it('stores the graph on the slice repo, not on the run repo', async () => {
    const r = await slicedRun();
    await send(r.token, [
      { type: 'engine_graph', runRepoId: r.runRepo.id, sliceSeq: 2, graph: GRAPH },
    ]);
    expect((await sliceRepoOf(r.s2.id)).engineGraph).toEqual(GRAPH);
    expect((await sliceRepoOf(r.s1.id)).engineGraph).toBeNull();
    const [runRepo] = await deps.db.select().from(runRepos).where(eq(runRepos.id, r.runRepo.id));
    expect(runRepo!.engineGraph).toBeNull();
    // An unknown slice changes nothing.
    await send(r.token, [
      { type: 'engine_graph', runRepoId: r.runRepo.id, sliceSeq: 7, graph: GRAPH },
    ]);
    expect((await sliceRepoOf(r.s1.id)).engineGraph).toBeNull();
  });
});
