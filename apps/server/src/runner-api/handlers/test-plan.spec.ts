import { runEvents, runRepos, runs } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createTestDeps, signUpAndLogIn, TEST_START_TIME, type TestDeps } from '../../../test/helpers.js';
import { SEED_SECRET_VALUE, seedRun, seedSandbox } from '../../../test/runs.js';
import { buildApp } from '../../app.js';

/** `finished` with the test plan's verdicts (PRD §7.4): stored on the run and its repos, shown in the run API. */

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

const runOf = async (id: string) => (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const runRepoOf = async (id: string) => (await deps.db.select().from(runRepos).where(eq(runRepos.id, id)))[0]!;

async function running(userId?: string) {
  const seeded = await seedRun(deps, { status: 'running' });
  if (userId) await deps.db.update(runs).set({ userId }).where(eq(runs.id, seeded.run.id));
  const { token } = await seedSandbox(deps, seeded.run.id, { status: 'running' });
  return { ...seeded, token };
}

async function send(token: string, events: unknown[]) {
  const res = await app.inject({
    method: 'POST',
    url: '/runner/v1/events',
    headers: { authorization: `Bearer ${token}` },
    payload: { seq: 1, events },
  });
  expect(res.statusCode, res.body).toBe(200);
}

const TEST_PLAN = {
  passed: 1,
  failed: 1,
  blocked: 1,
  cases: [
    { id: 'TP-1', title: 'Create an item', repo: 'acme/api', verdict: 'pass' },
    { id: 'TP-2', title: 'List items', repo: 'acme/api', verdict: 'fail', note: `Sent ${SEED_SECRET_VALUE}, got 500` },
    { id: 'TP-3', title: 'Checkout', repo: 'joint', verdict: 'blocked', note: 'The web app did not start' },
  ],
};

const finishedEvent = (runRepoId: string, extra: Record<string, unknown> = {}, repo: Record<string, unknown> = {}) => ({
  type: 'finished',
  outcome: 'partial',
  notDone: [],
  repos: [{ runRepoId, bundleKey: null, finalBaseSha: 'b'.repeat(40), setupFileAdded: false, ...repo }],
  ...extra,
});

describe('finished with a test plan', () => {
  it('stores the verdicts on the run and the repo’s not-done reason, secrets hidden', async () => {
    const { run, runRepo, token } = await running();
    const reason = `Test case TP-2 failed: List items (Sent ${SEED_SECRET_VALUE}, got 500)`;
    await send(token, [finishedEvent(runRepo.id, { testPlan: TEST_PLAN }, { notDoneReason: reason })]);
    const row = await runOf(run.id);
    // Nothing to publish: the run ends at once (`settlePublishedRun`).
    expect(row.status).toBe('partial');
    expect(row.testPlan).toEqual({
      ...TEST_PLAN,
      waived: 0,
      cases: [TEST_PLAN.cases[0], { ...TEST_PLAN.cases[1], note: 'Sent ••••, got 500' }, TEST_PLAN.cases[2]],
    });
    expect((await runRepoOf(runRepo.id)).notDoneReason).toBe('Test case TP-2 failed: List items (Sent ••••, got 500)');
    const [event] = await deps.db
      .select()
      .from(runEvents)
      .where(and(eq(runEvents.runId, run.id), eq(runEvents.type, 'run.finished')));
    expect(event!.data).toMatchObject({ testPlan: { passed: 1, failed: 1, blocked: 1, waived: 0 } });
  });

  it('keeps each case’s slice (stacked-slices PRD §7.2)', async () => {
    const { run, runRepo, token } = await running();
    const plan = { ...TEST_PLAN, cases: TEST_PLAN.cases.map((c, i) => ({ ...c, slice: i + 1 })) };
    await send(token, [finishedEvent(runRepo.id, { testPlan: plan })]);
    expect((await runOf(run.id)).testPlan!.cases.map((c) => c.slice)).toEqual([1, 2, 3]);
  });

  it('leaves both null without a test plan (an older runner)', async () => {
    const { run, runRepo, token } = await running();
    await send(token, [finishedEvent(runRepo.id, { outcome: 'done' })]);
    expect((await runOf(run.id)).testPlan).toBeNull();
    expect((await runRepoOf(runRepo.id)).notDoneReason).toBeNull();
  });

  it('is in the run API: the run’s testPlan and each repo’s notDoneReason', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const { run, runRepo, token } = await running(userId);
    const get = async () =>
      (await app.inject({ method: 'GET', url: `/api/v1/runs/${toApiId('run', run.id)}`, headers: { cookie } })).json();
    expect((await get()).run).toMatchObject({ testPlan: null, repos: [{ notDoneReason: null }] });
    await send(token, [finishedEvent(runRepo.id, { testPlan: TEST_PLAN }, { notDoneReason: 'Test case TP-2 failed: List items' })]);
    const view = (await get()).run;
    expect(view.testPlan.cases.map((c: { id: string; verdict: string }) => [c.id, c.verdict])).toEqual([
      ['TP-1', 'pass'],
      ['TP-2', 'fail'],
      ['TP-3', 'blocked'],
    ]);
    expect(view.repos[0].notDoneReason).toBe('Test case TP-2 failed: List items');
  });
});
