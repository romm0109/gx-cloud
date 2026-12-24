import { runRepos, runs, sliceRepos, slices } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import { RUN_EVENTS_CHANNEL } from '../../modules/events/service.js';

let deps: TestDeps;
let app: FastifyInstance;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
  await deps.listener.ready();
});
afterAll(async () => {
  await app?.close();
  await deps?.close();
});
beforeEach(() => deps.clock.set(TEST_START_TIME));

let seq = 0;
const post = (token: string, events: unknown[]) =>
  app.inject({
    method: 'POST',
    url: '/runner/v1/events',
    headers: { authorization: `Bearer ${token}` },
    payload: { seq: ++seq, events },
  });
async function send(token: string, events: unknown[]) {
  const res = await post(token, events);
  expect(res.statusCode, res.body).toBe(200);
}

const graphOf = async (runRepoId: string) =>
  (await deps.db.select().from(runRepos).where(eq(runRepos.id, runRepoId)))[0]!
    .engineGraph;

/** Resolves with the run's next `run_events` notification without an event id. */
function nextChange(runId: string): Promise<void> {
  return new Promise((resolve) => {
    const off = deps.listener.on(
      RUN_EVENTS_CHANNEL,
      (p: { runId?: string; eventId?: number | null }) => {
        if (p?.runId === runId && p.eventId === null) {
          off();
          resolve();
        }
      },
    );
  });
}

const GRAPH_A = {
  nodes: [
    {
      id: '1',
      title: 'Add login',
      status: 'running',
      startedAt: 1_700_000_000_000,
    },
    { id: '@gate', title: 'validate', status: 'pending', kind: 'gate' },
  ],
  edges: [{ from: '1', to: '@gate' }],
};
const GRAPH_B = {
  nodes: [
    { id: '1', title: 'Add login', status: 'done' },
    { id: '@gate', title: 'validate', status: 'a_status_from_the_future' },
    { id: '@merge', title: 'apply', status: 'pending' },
  ],
  edges: [
    { from: '1', to: '@gate' },
    { from: '@gate', to: '@merge' },
  ],
};

async function startedRun() {
  const seeded = await seedRun(deps);
  const { token } = await seedSandbox(deps, seeded.run.id);
  await app.inject({
    method: 'POST',
    url: '/runner/v1/hello',
    headers: { authorization: `Bearer ${token}` },
    payload: { generation: 1 },
  });
  return { ...seeded, token };
}

describe('engine_graph', () => {
  it('stores the graph, replaces it on the next event, and notifies the run’s listeners', async () => {
    const r = await startedRun();
    expect(await graphOf(r.runRepo.id)).toBeNull();

    let changed = nextChange(r.run.id);
    await send(r.token, [
      { type: 'engine_graph', runRepoId: r.runRepo.id, graph: GRAPH_A },
    ]);
    await changed;
    expect(await graphOf(r.runRepo.id)).toEqual(GRAPH_A);

    changed = nextChange(r.run.id);
    await send(r.token, [
      { type: 'engine_graph', runRepoId: r.runRepo.id, graph: GRAPH_B },
    ]);
    await changed;
    expect(await graphOf(r.runRepo.id)).toEqual(GRAPH_B);
  });

  it('refuses a runRepoId of another run, changing nothing', async () => {
    const r = await startedRun();
    const other = await seedRun(deps);
    await send(r.token, [
      { type: 'engine_graph', runRepoId: other.runRepo.id, graph: GRAPH_A },
    ]);
    await send(r.token, [
      { type: 'engine_graph', runRepoId: 'not-a-uuid', graph: GRAPH_A },
    ]);
    expect(await graphOf(other.runRepo.id)).toBeNull();
    expect(await graphOf(r.runRepo.id)).toBeNull();
  });

  it('refuses a graph over 512 KB with 400 and stores nothing, though the route takes bigger bodies', async () => {
    const r = await startedRun();
    await send(r.token, [
      { type: 'engine_graph', runRepoId: r.runRepo.id, graph: GRAPH_A },
    ]);

    const big = {
      nodes: Array.from({ length: 1000 }, (_, i) => ({
        id: String(i),
        title: 'x'.repeat(600),
        status: 'pending',
      })),
      edges: [],
    };
    expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(512 * 1024);
    const res = await post(r.token, [
      { type: 'progress', message: 'Before the graph' },
      { type: 'engine_graph', runRepoId: r.runRepo.id, graph: big },
    ]);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('engine_graph_too_large');
    expect(await graphOf(r.runRepo.id)).toEqual(GRAPH_A);
  });
});

describe('GET /api/v1/runs/:id', () => {
  it('returns each repo’s position and engine graph (null before the first event), and the tasks’ engine ids', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const r = await startedRun();
    await deps.db.update(runs).set({ userId }).where(eq(runs.id, r.run.id));
    const [second] = await deps.db
      .insert(runRepos)
      .values({
        runId: r.run.id,
        githubRepoId: r.repo.githubRepoId + 1_000_000,
        fullName: `${r.repo.fullName}-web`,
        position: 1,
        baseBranch: 'main',
        baseSha: 'b'.repeat(40),
        headBranch: r.runRepo.headBranch,
      })
      .returning();
    await send(r.token, [
      {
        type: 'tasks_planned',
        replaces: false,
        tasks: [
          {
            engineTaskId: '1',
            runRepoId: r.runRepo.id,
            title: 'Add login',
            spec: 'Do it',
            dependsOn: [],
          },
        ],
      },
    ]);
    const get = async () =>
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/runs/${toApiId('run', r.run.id)}`,
          headers: { cookie },
        })
      ).json().run;

    const before = await get();
    expect(
      before.repos.map((x: { position: number; engineGraph: unknown }) => [
        x.position,
        x.engineGraph,
      ]),
    ).toEqual([
      [0, null],
      [1, null],
    ]);
    expect(
      before.tasks.map((t: { engineTaskId: string }) => t.engineTaskId),
    ).toEqual(['1']);

    await send(r.token, [
      { type: 'engine_graph', runRepoId: second!.id, graph: GRAPH_B },
    ]);
    const after = await get();
    expect(after.repos[0]).toMatchObject({
      fullName: r.repo.fullName,
      position: 0,
      engineGraph: null,
    });
    expect(after.repos[1]).toMatchObject({
      fullName: second!.fullName,
      position: 1,
      engineGraph: GRAPH_B,
    });
  });

  it('gives a one-slice run’s repo its slice’s graph (the runner sends every graph with its slice)', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const r = await startedRun();
    await deps.db.update(runs).set({ userId }).where(eq(runs.id, r.run.id));
    const [slice] = await deps.db
      .insert(slices)
      .values({ runId: r.run.id, seq: 1, title: 'A', summary: 'a', state: 'running' })
      .returning();
    await deps.db.insert(sliceRepos).values({
      sliceId: slice!.id,
      runRepoId: r.runRepo.id,
      headBranch: 'gx/run',
      baseRef: 'main',
    });
    await send(r.token, [
      { type: 'engine_graph', runRepoId: r.runRepo.id, graph: GRAPH_B, sliceSeq: 1 },
    ]);
    const run = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/runs/${toApiId('run', r.run.id)}`,
        headers: { cookie },
      })
    ).json().run;
    expect(run.slices).toBeNull();
    expect(run.repos[0].engineGraph).toEqual(GRAPH_B);
  });
});
