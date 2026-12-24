import { runEvents, runs, sandboxes, slices } from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { deadlineRun } from '../../../test/deadlines.js';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedSandbox, withTx } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import { startCounting } from '../../modules/runs/compute.js';
import { PROGRESS_EVENT } from '../../modules/runs/service.js';
import { destroySandboxRow } from '../../modules/sandboxes/slice-jobs.js';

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

const MIN = 60_000;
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

const runOf = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const sandboxOf = async (id: string) =>
  (await deps.db.select().from(sandboxes).where(eq(sandboxes.id, id)))[0]!;
const eventsOf = async (runId: string, type: string) =>
  (
    await deps.db
      .select()
      .from(runEvents)
      .where(and(eq(runEvents.runId, runId), eq(runEvents.type, type)))
  ).map((e) => e.data);

/** A `running` run counting compute, with a main sandbox and a slice sandbox. */
async function runWithTwoSandboxes() {
  const r = await deadlineRun(deps, 'running');
  await deps.db
    .update(runs)
    .set({ computeCountingSince: deps.clock.now(), stepStartedAt: deps.clock.now() })
    .where(eq(runs.id, r.run.id));
  const [slice] = await deps.db
    .insert(slices)
    .values({ runId: r.run.id, seq: 1, title: 'S1', summary: 's', state: 'running' })
    .returning();
  const main = await seedSandbox(deps, r.run.id, { status: 'running' });
  const other = await seedSandbox(deps, r.run.id, {
    status: 'running',
    job: 'slice',
    sliceId: slice!.id,
  });
  return { ...r, main, other };
}

describe('ai_waiting / ai_resumed', () => {
  it('sets and clears each sandbox’s wait; the run’s is the earliest of its live sandboxes’', async () => {
    const r = await runWithTwoSandboxes();
    const t0 = deps.clock.now();
    await send(r.main.token, [{ type: 'ai_waiting', status: 529, step: 'task t1' }]);
    expect((await sandboxOf(r.main.sandbox.id)).waitingForAiSince).toEqual(t0);
    expect((await runOf(r.run.id)).waitingForAiSince).toEqual(t0);

    // A repeat keeps the first time; the other sandbox starts waiting later.
    deps.clock.advance(5 * MIN);
    const t5 = deps.clock.now();
    await send(r.main.token, [{ type: 'ai_waiting' }]);
    await send(r.other.token, [{ type: 'ai_waiting', status: 429 }]);
    expect((await sandboxOf(r.main.sandbox.id)).waitingForAiSince).toEqual(t0);
    expect((await sandboxOf(r.other.sandbox.id)).waitingForAiSince).toEqual(t5);
    expect((await runOf(r.run.id)).waitingForAiSince).toEqual(t0);

    deps.clock.advance(MIN);
    await send(r.main.token, [{ type: 'ai_resumed' }]);
    expect((await sandboxOf(r.main.sandbox.id)).waitingForAiSince).toBeNull();
    expect((await runOf(r.run.id)).waitingForAiSince).toEqual(t5);

    await send(r.other.token, [{ type: 'ai_resumed' }]);
    expect((await runOf(r.run.id)).waitingForAiSince).toBeNull();

    const lines = (await eventsOf(r.run.id, PROGRESS_EVENT)).map(
      (d) => (d as { message: string }).message,
    );
    expect(lines).toContain('Waiting for the AI provider (it answered 529, during task t1).');
    expect(lines).toContain('Waiting for the AI provider (it answered 429).');
    expect(lines).toContain('The AI provider answers again.');
  });

  it('compute pauses while the run waits and counts again when the wait clears', async () => {
    const r = await runWithTwoSandboxes();
    deps.clock.advance(10 * MIN);
    await send(r.main.token, [{ type: 'ai_waiting' }]);
    let run = await runOf(r.run.id);
    expect(run.computeCountingSince).toBeNull();
    expect(run.computeUsedMs).toBe(10 * MIN);
    expect(await eventsOf(r.run.id, 'compute.paused')).toHaveLength(1);

    // Nothing starts it while it waits.
    expect(await withTx(deps.db, (tx) => startCounting(tx, r.run.id, deps.clock.now()))).toBe(
      false,
    );

    deps.clock.advance(60 * MIN);
    await send(r.main.token, [{ type: 'ai_resumed' }]);
    run = await runOf(r.run.id);
    // The run is sliced and slice 1 builds: it counts from now, the hour waiting isn't counted.
    expect(run.computeCountingSince).toEqual(deps.clock.now());
    expect(run.computeUsedMs).toBe(10 * MIN);
    // The wait doesn't count toward the step's limit either.
    expect(run.stepStartedAt).toEqual(deps.clock.now());
  });

  it('moves the sandbox’s own step deadline on by the wait', async () => {
    const r = await deadlineRun(deps, 'running');
    const deadline = new Date(deps.clock.now().getTime() + 30 * MIN);
    const s = await seedSandbox(deps, r.run.id, { status: 'running', stepDeadlineAt: deadline });
    await send(s.token, [{ type: 'ai_waiting' }]);
    deps.clock.advance(2 * 60 * MIN);
    await send(s.token, [{ type: 'ai_resumed' }]);
    expect((await sandboxOf(s.sandbox.id)).stepDeadlineAt).toEqual(
      new Date(deadline.getTime() + 2 * 60 * MIN),
    );
  });

  it('a destroyed waiting sandbox doesn’t keep the run waiting', async () => {
    const r = await runWithTwoSandboxes();
    await send(r.main.token, [{ type: 'ai_waiting' }]);
    deps.clock.advance(MIN);
    await send(r.other.token, [{ type: 'ai_waiting' }]);
    const t1 = deps.clock.now();

    await withTx(deps.db, (tx) => destroySandboxRow(tx, deps, r.main.sandbox, 'replaced'));
    expect((await runOf(r.run.id)).waitingForAiSince).toEqual(t1);

    await deps.db
      .update(sandboxes)
      .set({ status: 'lost' })
      .where(eq(sandboxes.id, r.other.sandbox.id));
    await withTx(deps.db, (tx) => destroySandboxRow(tx, deps, r.other.sandbox, 'replaced'));
    const run = await runOf(r.run.id);
    expect(run.waitingForAiSince).toBeNull();
  });
});
