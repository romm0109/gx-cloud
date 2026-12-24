import { randomUUID } from 'node:crypto';
import {
  questions,
  runEvents,
  runnerCommands,
  runs,
  sandboxes,
  slices,
  tasks,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { deadlineRun } from '../../../test/deadlines.js';
import {
  createTestDeps,
  runJobsUntilIdle,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox, withTx } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import {
  SANDBOX_CAPABILITIES,
  type SandboxCapabilities,
} from '../../providers/sandbox/index.js';
import { sliceCheckpointKey } from '../../runner-api/handlers/checkpoint-saved.js';
import { watchdog } from '../deadlines/watchdog.js';
import { answerQuestions } from '../questions/service.js';
import { cancelRun } from '../runs/cancel.js';
import {
  pauseSandbox,
  pauseSliceSandboxes,
  resumeSandbox,
  resumeSliceSandboxes,
} from './pause-jobs.js';
import { hashToken, newRunToken } from './service.js';

/**
 * A provider that can't pause (`capabilities.pause === 'none'`, OpenShift, R4): a waiting run keeps
 * its main sandbox running, subscription or API key, and the answer reaches that same sandbox;
 * slice and demo sandboxes paused while the login relay is down are cold-paused (destroyed after
 * their pause checkpoint, started again as the next generation).
 */

let deps: TestDeps;
let app: FastifyInstance;
let original: SandboxCapabilities;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
  original = deps.fakes.sandboxes.capabilities;
});
afterAll(async () => {
  await app?.close();
  await deps?.close();
});
beforeEach(() => {
  deps.clock.set(TEST_START_TIME);
  deps.fakes.sandboxes.capabilities = { ...SANDBOX_CAPABILITIES.memory, pause: 'none' };
});
afterEach(() => {
  deps.fakes.sandboxes.capabilities = original;
  vi.restoreAllMocks();
});

const MIN = 60_000;
const SIZE = { cpu: 2048, memoryMb: 4096, diskGb: 20 };
const at = (min: number) => new Date(TEST_START_TIME.getTime() + min * MIN);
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

const runRow = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const sandboxesOf = (runId: string) =>
  deps.db
    .select()
    .from(sandboxes)
    .where(eq(sandboxes.runId, runId))
    .orderBy(asc(sandboxes.createdAt), asc(sandboxes.generation));
const eventsOf = (runId: string) =>
  deps.db.select().from(runEvents).where(eq(runEvents.runId, runId));
/** The provider calls of one sandbox. */
const callsOn = (providerId: string) =>
  deps.fakes.sandboxes.calls
    .filter((c) => c.args[0] === providerId)
    .map((c) => c.method);

/** The provider's `create` calls for the run. */
const createsFor = (runId: string) =>
  deps.fakes.sandboxes.calls.filter(
    (c) => c.method === 'create' && (c.args[0] as { runId?: string })?.runId === runId,
  );

/** The `ops_alert` checks logged for `runId` while `fn` runs. */
async function alertsDuring(runId: string, fn: () => Promise<void>) {
  const spy = vi.spyOn(deps.logger, 'error');
  try {
    await fn();
    return spy.mock.calls
      .map(([o]) => o as { event?: string; check?: string; runId?: string })
      .filter((o) => o.event === 'ops_alert' && o.runId === runId)
      .map((o) => o.check);
  } finally {
    spy.mockRestore();
  }
}

/** Registers the row's sandbox with the memory provider, running. */
function atProvider(runId: string, s: { providerSandboxId: string | null; generation: number }) {
  deps.fakes.sandboxes.sandboxes.set(s.providerSandboxId!, {
    providerId: s.providerSandboxId!,
    state: 'running',
    spec: { runId, generation: s.generation, env: {}, allowOut: [], maxLifetimeSeconds: 1, resources: SIZE },
  });
}

function question(questionId: string) {
  return {
    type: 'question_opened',
    questionId,
    kind: 'clarify',
    escalationId: null,
    parentQuestionId: null,
    prompt: 'Which cache?',
    reason: 'The spec names two.',
    evidence: null,
    options: [
      { id: 'redis', label: 'Redis', detail: '', recommended: true },
      { id: 'pg', label: 'Postgres', detail: '', recommended: false },
    ],
    recommendationReason: 'First in the spec.',
    blocksEngineTaskIds: [],
  };
}

/**
 * A `running` run counting compute since TEST_START_TIME, its main sandbox running at the
 * provider. At minute 10 the runner asks a question and goes idle: the run waits for the user.
 */
async function waitingRun(access: 'subscription' | 'api_key', provider: 'claude' | 'codex') {
  const seeded = await seedRun(deps, { accessMode: access, provider });
  const { token, sandbox } = await seedSandbox(deps, seeded.run.id, { status: 'running' });
  atProvider(seeded.run.id, sandbox);
  await deps.db
    .update(runs)
    .set({ status: 'running', computeCountingSince: TEST_START_TIME, stepStartedAt: TEST_START_TIME })
    .where(eq(runs.id, seeded.run.id));
  const questionId = randomUUID();
  deps.clock.set(at(10));
  await send(token, [question(questionId), { type: 'idle' }]);
  expect(await runRow(seeded.run.id)).toMatchObject({
    status: 'waiting_for_you',
    computeCountingSince: null,
  });
  return { ...seeded, token, main: sandbox, questionId };
}

const mainCheckpoint = (runId: string) => ({
  type: 'checkpoint_saved',
  key: `runs/${runId}/checkpoint.tar.gz`,
  reason: 'pause',
});

describe('the main sandbox while the run waits on the user', () => {
  it.each([
    ['a Claude subscription run', 'subscription', 'claude'],
    ['an API key run', 'api_key', 'claude'],
  ] as const)('%s keeps it running: no pause and no destroy', async (_, access, provider) => {
    const r = await waitingRun(access, provider);
    await send(r.token, [mainCheckpoint(r.run.id)]);
    await runJobsUntilIdle(deps);
    // Twice is harmless.
    await pauseSandbox({ runId: r.run.id }, deps);

    expect(callsOn(r.main.providerSandboxId!)).not.toContain('pause');
    expect(callsOn(r.main.providerSandboxId!)).not.toContain('destroy');
    const [row] = await sandboxesOf(r.run.id);
    expect(row).toMatchObject({ status: 'running', destroyedAt: null, destroyReason: null });
    expect(deps.fakes.sandboxes.sandboxes.get(r.main.providerSandboxId!)!.state).toBe('running');
    expect(createsFor(r.run.id)).toHaveLength(0);
  });

  it('an API key run gets the answer in the same sandbox: no new generation, no recovery', async () => {
    const r = await waitingRun('api_key', 'claude');
    await send(r.token, [mainCheckpoint(r.run.id)]);
    await runJobsUntilIdle(deps);

    // Answered an hour later: the same sandbox goes on.
    deps.clock.set(at(70));
    await answerQuestions(deps, r.user.id, [{ questionId: r.questionId, optionId: 'pg' }], 'web');
    await runJobsUntilIdle(deps);

    expect(createsFor(r.run.id)).toHaveLength(0);
    const rows = await sandboxesOf(r.run.id);
    expect(rows.map((s) => [s.generation, s.job, s.status, s.destroyReason])).toEqual([
      [1, 'main', 'running', null],
    ]);
    expect(callsOn(r.main.providerSandboxId!)).toEqual(
      expect.not.arrayContaining(['pause', 'resume', 'destroy']),
    );
    const run = await runRow(r.run.id);
    expect(run.status).toBe('running');
    expect(run.recoveryCount).toBe(0);
    // Waiting didn't count; the hour after the question isn't charged.
    expect(run.computeUsedMs).toBe(10 * MIN);
    const statuses = (await eventsOf(r.run.id))
      .filter((e) => e.type === 'run.status')
      .map((e) => (e.data as { to: string }).to);
    expect(statuses).not.toContain('recovering');
    const answers = await deps.db
      .select()
      .from(runnerCommands)
      .where(and(eq(runnerCommands.runId, r.run.id), eq(runnerCommands.type, 'answers')));
    expect(answers.map((a) => a.sandboxId)).toEqual([r.main.id]);
  });

  it('a main sandbox cold-paused by an older server is started again from the checkpoint once answered', async () => {
    const r = await waitingRun('api_key', 'claude');
    await send(r.token, [mainCheckpoint(r.run.id)]);
    await runJobsUntilIdle(deps);
    // An older server cold-paused it, and its answer raced the cold pause: no resume got queued.
    await deps.db
      .update(sandboxes)
      .set({ status: 'destroyed', destroyedAt: at(11), destroyReason: 'cold_pause' })
      .where(eq(sandboxes.id, r.main.id));
    await deps.db
      .update(questions)
      .set({ status: 'answered', answerOptionId: 'pg', answeredAt: at(20) })
      .where(eq(questions.id, r.questionId));
    deps.clock.set(at(30));
    await watchdog(deps);
    await runJobsUntilIdle(deps);
    const rows = await sandboxesOf(r.run.id);
    expect(rows.map((s) => [s.generation, s.status])).toEqual([
      [1, 'destroyed'],
      [2, 'creating'],
    ]);
    expect((await runRow(r.run.id)).recoveryCount).toBe(0);
  });

  it('compute counts again after the answer by the same rule as a resume', async () => {
    // A Codex subscription run builds in its main sandbox: `running` counts.
    const r = await waitingRun('subscription', 'codex');
    await send(r.token, [mainCheckpoint(r.run.id)]);
    await runJobsUntilIdle(deps);
    deps.clock.set(at(70));
    await answerQuestions(deps, r.user.id, [{ questionId: r.questionId, optionId: 'redis' }], 'web');
    await runJobsUntilIdle(deps);
    expect(await runRow(r.run.id)).toMatchObject({
      status: 'running',
      computeUsedMs: 10 * MIN,
      computeCountingSince: at(70),
    });
    expect(callsOn(r.main.providerSandboxId!)).toEqual(
      expect.not.arrayContaining(['pause', 'resume', 'destroy']),
    );
  });

  it('the watchdog trips nothing while the run waits, past every grace', async () => {
    const sub = await waitingRun('subscription', 'claude');
    const key = await waitingRun('api_key', 'claude');
    await send(sub.token, [mainCheckpoint(sub.run.id)]);
    await send(key.token, [mainCheckpoint(key.run.id)]);
    await runJobsUntilIdle(deps);
    // Two hours without a single report from the sandbox.
    deps.clock.set(at(10 + 2 * 60));
    expect(await alertsDuring(sub.run.id, () => watchdog(deps))).toEqual([]);
    expect(await alertsDuring(key.run.id, () => watchdog(deps))).toEqual([]);
    await runJobsUntilIdle(deps);
    for (const r of [sub, key])
      expect(await sandboxesOf(r.run.id)).toEqual([
        expect.objectContaining({ status: 'running', destroyedAt: null }),
      ]);
    for (const r of [sub, key]) {
      expect(await runRow(r.run.id)).toMatchObject({ status: 'waiting_for_you', recoveryCount: 0 });
    }
  });

  it('a cancel of the waiting run ends it cancelled without resuming anything', async () => {
    const r = await waitingRun('api_key', 'claude');
    await send(r.token, [mainCheckpoint(r.run.id)]);
    await runJobsUntilIdle(deps);
    await cancelRun(deps, r.user.id, toApiId('run', r.run.id));
    await runJobsUntilIdle(deps);
    expect((await runRow(r.run.id)).status).toBe('cancelled');
    expect(deps.fakes.sandboxes.calls.filter((c) => c.method === 'resume')).toHaveLength(0);
    expect(callsOn(r.main.providerSandboxId!)).not.toContain('pause');
    // No new generation is started.
    expect((await sandboxesOf(r.run.id)).map((s) => s.generation)).toEqual([1]);
  });
});

describe('slice and demo sandboxes while the login relay is down', () => {
  /**
   * A Claude subscription run in `running`: its main sandbox (the login relay), slice 1 building
   * in its slice sandbox with task 1 `running`, and optionally a demo sandbox of slice 1.
   */
  async function relayRun() {
    const r = await deadlineRun(deps, 'running');
    await deps.db
      .update(runs)
      .set({ accessMode: 'subscription', provider: 'claude', stepStartedAt: deps.clock.now() })
      .where(eq(runs.id, r.run.id));
    const [slice] = await deps.db
      .insert(slices)
      .values({ runId: r.run.id, seq: 1, title: 'S1', summary: 'slice 1', state: 'running' })
      .returning();
    const task = await r.addTask({
      engineTaskId: 's1t1',
      sliceId: slice!.id,
      state: 'running',
      attempt: 2,
      startedAt: deps.clock.now(),
    });
    const main = await seedSandbox(deps, r.run.id, { status: 'running' });
    const box = await seedSandbox(deps, r.run.id, {
      status: 'running',
      job: 'slice',
      sliceId: slice!.id,
      restarts: 1,
    });
    const demo = await seedSandbox(deps, r.run.id, {
      status: 'running',
      job: 'demo',
      sliceId: slice!.id,
    });
    for (const s of [main.sandbox, box.sandbox, demo.sandbox]) atProvider(r.run.id, s);
    await fresh(r.run.id);
    return { ...r, slice: slice!, task, main: main.sandbox, box: box.sandbox, boxToken: box.token, demo: demo.sandbox };
  }

  /** Every live sandbox of the run reported just now. */
  const fresh = (runId: string) =>
    deps.db
      .update(sandboxes)
      .set({ lastSeenAt: deps.clock.now() })
      .where(and(eq(sandboxes.runId, runId), isNull(sandboxes.destroyedAt)));

  /** The relay goes down: the run signs in again, and its slice and demo sandboxes get `pause_sandbox`. */
  async function relayDown(runId: string) {
    await deps.db.update(runs).set({ status: 'signing_in' }).where(eq(runs.id, runId));
    await withTx(deps.db, (tx) => pauseSliceSandboxes(tx, deps, runId));
    await runJobsUntilIdle(deps, { only: ['pause_sandbox'] });
  }

  it('cold-pauses them after the slice’s pause checkpoint, then starts the next generation once the relay is back', async () => {
    const r = await relayRun();
    await relayDown(r.run.id);

    // The demo sandbox (it restores nothing) is cold-paused at once; the slice sandbox is asked
    // for its pause checkpoint first.
    let rows = await sandboxesOf(r.run.id);
    const byId = (id: string) => rows.find((s) => s.id === id)!;
    expect(byId(r.demo.id)).toMatchObject({ status: 'destroyed', destroyReason: 'cold_pause' });
    expect(byId(r.box.id).status).toBe('running');
    const asked = await deps.db
      .select()
      .from(runnerCommands)
      .where(and(eq(runnerCommands.runId, r.run.id), eq(runnerCommands.type, 'prepare_pause')));
    expect(asked.map((c) => c.sandboxId)).toEqual([r.box.id]);
    // Asked again (the job ran twice): one command only.
    await pauseSandbox({ runId: r.run.id, sandboxId: r.box.id }, deps);
    expect(
      await deps.db
        .select()
        .from(runnerCommands)
        .where(and(eq(runnerCommands.runId, r.run.id), eq(runnerCommands.type, 'prepare_pause'))),
    ).toHaveLength(1);

    // The slice sandbox saves its pause checkpoint: it is cold-paused.
    const key = sliceCheckpointKey(r.run.id, r.slice.id);
    const info = vi.spyOn(deps.logger, 'info');
    await send(r.boxToken, [{ type: 'checkpoint_saved', key, reason: 'pause', mergedEngineTaskIds: [] }]);
    await runJobsUntilIdle(deps, { only: ['pause_sandbox'] });
    rows = await sandboxesOf(r.run.id);
    expect(byId(r.box.id)).toMatchObject({
      status: 'destroyed',
      destroyReason: 'cold_pause',
      destroyedAt: deps.clock.now(),
    });
    expect(
      info.mock.calls.filter(
        ([o, msg]) => msg === 'sandbox destroyed' && (o as { reason?: string }).reason === 'cold_pause',
      ),
    ).toHaveLength(1);
    const paused = (await eventsOf(r.run.id)).filter((e) => e.type === 'sandbox.paused');
    expect(paused.map((e) => e.data)).toEqual(
      expect.arrayContaining([
        { generation: 1, job: 'demo', cold: true },
        { generation: 1, job: 'slice', cold: true },
      ]),
    );
    for (const s of [r.box, r.demo]) {
      expect(callsOn(s.providerSandboxId!)).toContain('destroy');
      expect(callsOn(s.providerSandboxId!)).not.toContain('pause');
    }
    // The main sandbox is never cold-paused.
    expect(byId(r.main.id).status).toBe('running');
    expect(callsOn(r.main.providerSandboxId!)).not.toContain('destroy');

    // The relay is back: the next generation of each, same job and slice, same restart count.
    deps.clock.set(at(30));
    await deps.db.update(runs).set({ status: 'running' }).where(eq(runs.id, r.run.id));
    await withTx(deps.db, (tx) => resumeSliceSandboxes(tx, deps, r.run.id));
    await runJobsUntilIdle(deps, { only: ['resume_sandbox', 'create_sandbox'] });
    // Twice is harmless.
    await resumeSandbox({ runId: r.run.id, sandboxId: r.box.id }, deps);
    await runJobsUntilIdle(deps, { only: ['create_sandbox'] });

    rows = await sandboxesOf(r.run.id);
    const next = (job: string) => rows.filter((s) => s.job === job && s.generation === 2);
    expect(next('slice')).toHaveLength(1);
    expect(next('slice')[0]).toMatchObject({ sliceId: r.slice.id, restarts: 1, status: 'creating' });
    expect(next('demo')).toHaveLength(1);
    expect(next('demo')[0]).toMatchObject({ sliceId: r.slice.id, restarts: 0 });
    expect(next('main')).toHaveLength(0);
    expect(deps.fakes.sandboxes.calls.filter((c) => c.method === 'resume')).toHaveLength(0);
    // Not a recovery: the run and the slice didn't move, and task attempts stayed.
    expect((await runRow(r.run.id)).status).toBe('running');
    expect((await deps.db.select().from(slices).where(eq(slices.id, r.slice.id)))[0]!.state).toBe('running');
    const [task] = await deps.db.select().from(tasks).where(eq(tasks.id, r.task.id));
    expect(task).toMatchObject({ attempt: 2, state: 'running' });

    // The new slice sandbox restores the slice's latest checkpoint.
    const token = newRunToken();
    await deps.db
      .update(sandboxes)
      .set({ runTokenHash: hashToken(token) })
      .where(eq(sandboxes.id, next('slice')[0]!.id));
    const hello = await app.inject({
      method: 'POST',
      url: '/runner/v1/hello',
      headers: { authorization: `Bearer ${token}` },
      payload: { generation: 2 },
    });
    expect(hello.statusCode, hello.body).toBe(200);
    expect(hello.json().restore?.checkpointUrl).toContain(key);
  });

  it('the watchdog trips nothing for cold-paused slices, while the relay is down and after it is back', async () => {
    const r = await relayRun();
    await relayDown(r.run.id);
    await send(r.boxToken, [
      { type: 'checkpoint_saved', key: sliceCheckpointKey(r.run.id, r.slice.id), reason: 'pause' },
    ]);
    await runJobsUntilIdle(deps, { only: ['pause_sandbox'] });
    expect((await sandboxesOf(r.run.id)).filter((s) => s.destroyReason === 'cold_pause')).toHaveLength(2);

    // Past the boot, dead sandbox and slice_no_worker graces, the main sandbox still reporting.
    deps.clock.set(at(10));
    await fresh(r.run.id);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);

    // The relay is back, but `resume_sandbox` hasn't run yet.
    await deps.db.update(runs).set({ status: 'running', stepStartedAt: deps.clock.now() }).where(eq(runs.id, r.run.id));
    deps.clock.set(at(15));
    await fresh(r.run.id);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
    const rows = await sandboxesOf(r.run.id);
    expect(rows.filter((s) => s.status === 'lost')).toEqual([]);
    expect(rows.filter((s) => s.generation > 1)).toEqual([]);
    expect((await deps.db.select().from(slices).where(eq(slices.id, r.slice.id)))[0]!.state).toBe('running');
    expect(
      (await eventsOf(r.run.id))
        .filter((e) => e.type === 'run.status')
        .map((e) => (e.data as { to: string }).to),
    ).not.toContain('recovering');
  });

  it('the relay came back before the checkpoint: the slice sandbox goes on running', async () => {
    const r = await relayRun();
    await relayDown(r.run.id);
    await deps.db.update(runs).set({ status: 'running' }).where(eq(runs.id, r.run.id));
    await send(r.boxToken, [
      { type: 'checkpoint_saved', key: sliceCheckpointKey(r.run.id, r.slice.id), reason: 'pause' },
    ]);
    await runJobsUntilIdle(deps, { only: ['pause_sandbox'] });
    const box = (await sandboxesOf(r.run.id)).find((s) => s.id === r.box.id)!;
    expect(box).toMatchObject({ status: 'running', destroyedAt: null });
    expect(callsOn(r.box.providerSandboxId!)).not.toContain('destroy');
  });

  it('a cancel with cold-paused slices recreates no sandbox and resumes nothing', async () => {
    const r = await relayRun();
    await relayDown(r.run.id);
    await send(r.boxToken, [
      { type: 'checkpoint_saved', key: sliceCheckpointKey(r.run.id, r.slice.id), reason: 'pause' },
    ]);
    await runJobsUntilIdle(deps, { only: ['pause_sandbox'] });
    await cancelRun(deps, r.user.id, toApiId('run', r.run.id));
    await runJobsUntilIdle(deps);
    expect((await runRow(r.run.id)).status).toBe('cancelled');
    expect(deps.fakes.sandboxes.calls.filter((c) => c.method === 'resume')).toHaveLength(0);
    expect((await sandboxesOf(r.run.id)).filter((s) => s.generation > 1)).toEqual([]);
  });

  it('a freeze provider still pauses and resumes them in place', async () => {
    deps.fakes.sandboxes.capabilities = original;
    const r = await relayRun();
    await relayDown(r.run.id);
    let rows = await sandboxesOf(r.run.id);
    expect(rows.filter((s) => s.job !== 'main').map((s) => s.status)).toEqual(['paused', 'paused']);
    expect(rows.filter((s) => s.destroyReason === 'cold_pause')).toEqual([]);
    await deps.db.update(runs).set({ status: 'running' }).where(eq(runs.id, r.run.id));
    await withTx(deps.db, (tx) => resumeSliceSandboxes(tx, deps, r.run.id));
    await runJobsUntilIdle(deps, { only: ['resume_sandbox'] });
    rows = await sandboxesOf(r.run.id);
    expect(rows.map((s) => s.status)).toEqual(['running', 'running', 'running']);
    expect(rows.every((s) => s.generation === 1)).toBe(true);
  });
});
