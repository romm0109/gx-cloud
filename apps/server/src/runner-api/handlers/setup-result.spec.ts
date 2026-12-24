import {
  repoSetups,
  runEvents,
  runRepos,
  runs,
} from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { SEED_SECRET_VALUE, seedRun, seedSandbox } from '../../../test/runs.js';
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

const AGENT_SPEC = {
  runtime: {},
  install: ['npm install --no-audit --no-fund'],
  build: [],
  lint: [],
  test: ['npm test'],
  env: {},
  secrets: ['STRIPE_TEST_KEY'],
};

let seq = 0;
async function booted() {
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

async function send(token: string, events: unknown[]) {
  const res = await app.inject({
    method: 'POST',
    url: '/runner/v1/events',
    headers: { authorization: `Bearer ${token}` },
    payload: { seq: ++seq, events },
  });
  expect(res.statusCode, res.body).toBe(200);
}

const setupOf = async (repoId: string) =>
  (
    await deps.db.select().from(repoSetups).where(eq(repoSetups.repoId, repoId))
  )[0];
const runRepoOf = async (id: string) =>
  (await deps.db.select().from(runRepos).where(eq(runRepos.id, id)))[0]!;
const eventsOf = async (runId: string, type: string) =>
  (
    await deps.db.select().from(runEvents).where(eq(runEvents.runId, runId))
  ).filter((e) => e.type === type);

const result = (runRepoId: string, over: Record<string, unknown> = {}) => ({
  type: 'setup_result',
  runRepoId,
  source: 'agent',
  ok: true,
  spec: AGENT_SPEC,
  problem: null,
  baselineFailures: [],
  ...over,
});

describe('clone_done', () => {
  it('records repo.cloned, and skips another run’s repo', async () => {
    const a = await booted();
    const b = await booted();
    await send(a.token, [
      { type: 'clone_done', runRepoId: a.runRepo.id },
      { type: 'clone_done', runRepoId: b.runRepo.id },
      { type: 'clone_done', runRepoId: 'not-a-uuid' },
    ]);
    const cloned = await eventsOf(a.run.id, 'repo.cloned');
    expect(cloned.map((e) => e.data)).toEqual([{ runRepoId: a.runRepo.id }]);
    expect(await eventsOf(b.run.id, 'repo.cloned')).toEqual([]);
  });
});

describe('setup_result', () => {
  it('stores the baseline failures on the run repo and in the event', async () => {
    const r = await booted();
    const baseline = [
      { name: 'auth.spec', secrets: [] },
      { name: 'npm test', secrets: ['STRIPE_TEST_KEY'] },
    ];
    await send(r.token, [result(r.runRepo.id, { baselineFailures: baseline })]);
    expect(await runRepoOf(r.runRepo.id)).toMatchObject({
      baselineFailures: baseline,
    });
    const ev = await eventsOf(r.run.id, 'repo.setup');
    expect(ev.map((e) => e.data)).toMatchObject([
      { runRepoId: r.runRepo.id, baselineFailures: baseline },
    ]);
  });

  it('saves an agent-made setup and records the source', async () => {
    const r = await booted();
    deps.clock.advance(60_000);
    await send(r.token, [result(r.runRepo.id)]);
    expect(await runRepoOf(r.runRepo.id)).toMatchObject({
      setupSource: 'agent',
      baselineFailures: [],
    });
    expect(await setupOf(r.repo.id)).toMatchObject({
      spec: AGENT_SPEC,
      specVersion: 1,
      createdByRunId: r.run.id,
      lastSucceededAt: deps.clock.now(),
    });
    const ev = await eventsOf(r.run.id, 'repo.setup');
    expect(ev.map((e) => e.data)).toMatchObject([
      { runRepoId: r.runRepo.id, source: 'agent', baselineFailures: [] },
    ]);
  });

  it('doesn’t save an agent-made setup holding a secret value', async () => {
    const r = await booted();
    const before = await setupOf(r.repo.id);
    const leaky = {
      ...AGENT_SPEC,
      test: [`STRIPE_TEST_KEY=${SEED_SECRET_VALUE} npm test`],
    };
    await send(r.token, [
      result(r.runRepo.id, { spec: leaky }),
    ]);
    expect(await setupOf(r.repo.id)).toEqual(before);
    expect(JSON.stringify(await setupOf(r.repo.id))).not.toContain(
      SEED_SECRET_VALUE,
    );
    expect(await runRepoOf(r.runRepo.id)).toMatchObject({
      setupSource: 'agent',
    });
  });

  it('marks a saved setup as working', async () => {
    const r = await booted();
    const before = (await setupOf(r.repo.id))!;
    deps.clock.advance(3_600_000);
    await send(r.token, [
      result(r.runRepo.id, {
        source: 'saved',
        spec: before.spec,
        problem: 'no_tests',
      }),
    ]);
    const after = (await setupOf(r.repo.id))!;
    expect(after.lastSucceededAt).toEqual(deps.clock.now());
    expect(after.spec).toEqual(before.spec);
    expect(await runRepoOf(r.runRepo.id)).toMatchObject({
      setupSource: 'saved',
    });
  });

  it('saves nothing for a failed setup, a repo file, or an unselected repo', async () => {
    const r = await booted();
    const before = await setupOf(r.repo.id);
    await send(r.token, [
      result(r.runRepo.id, {
        ok: false,
        problem: 'build_failed:npm run build',
      }),
    ]);
    expect(await setupOf(r.repo.id)).toEqual(before);
    expect(await runRepoOf(r.runRepo.id)).toMatchObject({
      setupSource: 'agent',
      baselineFailures: [],
    });
    await send(r.token, [result(r.runRepo.id, { source: 'repo_file' })]);
    expect(await setupOf(r.repo.id)).toEqual(before);

    const u = await booted();
    await deps.db
      .update(runRepos)
      .set({ repoId: null })
      .where(eq(runRepos.id, u.runRepo.id));
    const kept = await setupOf(u.repo.id);
    await send(u.token, [result(u.runRepo.id)]);
    expect(await setupOf(u.repo.id)).toEqual(kept);
    expect(await runRepoOf(u.runRepo.id)).toMatchObject({
      setupSource: 'agent',
    });
    expect(
      (await deps.db.select().from(runs).where(eq(runs.id, u.run.id)))[0]!
        .status,
    ).toBe('setting_up');
  });
});
