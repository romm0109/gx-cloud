import { randomUUID } from 'node:crypto';
import { questions, runs, sandboxes } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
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
import { checkDeadlines } from '../deadlines/service.js';
import { checkSteps, watchdog } from '../deadlines/watchdog.js';
import { cancelRun } from '../runs/cancel.js';
import { recoverRun } from '../sandboxes/recovery.js';
import { hashToken, newRunToken } from '../sandboxes/service.js';
import { answerQuestions } from './service.js';

/** The planner's questions: the run waits for the user, which isn't planning time, then plans on. */

let deps: TestDeps;
let app: FastifyInstance;
let original: SandboxCapabilities;
let seq = 0;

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
beforeEach(() => deps.clock.set(TEST_START_TIME));
afterEach(() => {
  deps.fakes.sandboxes.capabilities = original;
});

const MIN = 60_000;
const at = (min: number) => new Date(TEST_START_TIME.getTime() + min * MIN);

async function send(token: string, events: unknown[]) {
  const res = await app.inject({
    method: 'POST',
    url: '/runner/v1/events',
    headers: { authorization: `Bearer ${token}` },
    payload: { seq: ++seq, events },
  });
  expect(res.statusCode, res.body).toBe(200);
}

const clarify = (questionId: string) => ({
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
});

const runRow = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const sandboxesOf = (runId: string) =>
  deps.db
    .select()
    .from(sandboxes)
    .where(eq(sandboxes.runId, runId))
    .orderBy(asc(sandboxes.generation));

/** A run planning since TEST_START_TIME whose planner asks `n` questions at minute 10 and goes idle. */
async function askingRun(pause: SandboxCapabilities['pause'], n = 1) {
  deps.fakes.sandboxes.capabilities = { ...SANDBOX_CAPABILITIES.memory, pause };
  const seeded = await seedRun(deps);
  const { token, sandbox } = await seedSandbox(deps, seeded.run.id, { status: 'running' });
  deps.fakes.sandboxes.sandboxes.set(sandbox.providerSandboxId!, {
    providerId: sandbox.providerSandboxId!,
    state: 'running',
    spec: {
      runId: seeded.run.id,
      generation: 1,
      env: {},
      allowOut: [],
      maxLifetimeSeconds: 1,
      resources: { cpu: 2048, memoryMb: 4096, diskGb: 20 },
    },
  });
  await deps.db
    .update(runs)
    .set({ status: 'planning', stepStartedAt: TEST_START_TIME })
    .where(eq(runs.id, seeded.run.id));
  const ids = Array.from({ length: n }, () => randomUUID());
  deps.clock.set(at(10));
  await send(token, [...ids.map(clarify), { type: 'idle' }]);
  await send(token, [
    { type: 'checkpoint_saved', key: `runs/${seeded.run.id}/checkpoint.tar.gz`, reason: 'pause', phase: 'planning' },
  ]);
  await runJobsUntilIdle(deps);
  return { ...seeded, token, sandbox, ids };
}

describe.each([
  ['a provider that pauses', SANDBOX_CAPABILITIES.memory.pause, 'paused'],
  ['a provider that can’t pause', 'none', 'running'],
] as const)('a planner question on %s', (_, pause, waitingState) => {
  it('an answer after more than 45 minutes takes the run back to planning with a fresh clock', async () => {
    const r = await askingRun(pause);
    expect(await runRow(r.run.id)).toMatchObject({
      status: 'waiting_for_you',
      computeCountingSince: null,
    });
    expect((await sandboxesOf(r.run.id))[0]!.status).toBe(waitingState);
    deps.clock.set(at(100));
    await checkSteps(deps);

    await answerQuestions(deps, r.user.id, [{ questionId: r.ids[0]!, optionId: 'pg' }], 'web');
    await runJobsUntilIdle(deps);
    expect(await runRow(r.run.id)).toMatchObject({
      status: 'planning',
      stepStartedAt: at(100),
      computeCountingSince: null,
      recoveryCount: 0,
    });
    // The planner has its whole 45 minutes again, and no more.
    deps.clock.set(at(144));
    await checkSteps(deps);
    expect((await runRow(r.run.id)).status).toBe('planning');
    deps.clock.set(at(146));
    await checkSteps(deps);
    expect((await runRow(r.run.id)).status).toBe('recovering');
  });

  it('nobody answers: the recommended option is applied after 24 hours, in the same sandbox', async () => {
    const r = await askingRun(pause);
    for (let min = 40; min < 1450; min += 120) {
      deps.clock.set(at(min));
      await watchdog(deps);
      await runJobsUntilIdle(deps);
      expect((await runRow(r.run.id)).status).toBe('waiting_for_you');
    }
    deps.clock.set(at(1451));
    await checkDeadlines(deps);
    await runJobsUntilIdle(deps);
    expect(await runRow(r.run.id)).toMatchObject({
      status: 'planning',
      stepStartedAt: at(1451),
      recoveryCount: 0,
    });
    expect(await sandboxesOf(r.run.id)).toEqual([
      expect.objectContaining({ generation: 1, status: 'running', restarts: 0 }),
    ]);
  });

  it('waits until every question is answered', async () => {
    const r = await askingRun(pause, 2);
    const answer = async (id: string) => {
      await answerQuestions(deps, r.user.id, [{ questionId: id, optionId: 'pg' }], 'web');
      await runJobsUntilIdle(deps);
    };
    deps.clock.set(at(60));
    await answer(r.ids[0]!);
    expect((await runRow(r.run.id)).status).toBe('waiting_for_you');
    deps.clock.set(at(120));
    await checkSteps(deps);
    await answer(r.ids[1]!);
    expect(await runRow(r.run.id)).toMatchObject({
      status: 'planning',
      stepStartedAt: at(120),
      recoveryCount: 0,
    });
  });

  it('a sandbox lost while it waits plans on in a new one, which waits again', async () => {
    const r = await askingRun(pause);
    deps.clock.set(at(60));
    await withTx(deps.db, (tx) => recoverRun(tx, deps, r.run.id, 'sandbox_lost', 1));
    await runJobsUntilIdle(deps);
    const token = await newestToken(r.run.id);
    const hello = await app.inject({
      method: 'POST',
      url: '/runner/v1/hello',
      headers: { authorization: `Bearer ${token}` },
      payload: { generation: 2 },
    });
    expect(hello.statusCode, hello.body).toBe(200);
    expect((await runRow(r.run.id)).status).toBe('planning');
    // The same question, asked again: the run waits for its answer again.
    await send(token, [clarify(r.ids[0]!), { type: 'idle' }]);
    expect((await runRow(r.run.id)).status).toBe('waiting_for_you');
    await answerQuestions(deps, r.user.id, [{ questionId: r.ids[0]!, optionId: 'pg' }], 'web');
    await runJobsUntilIdle(deps);
    expect((await runRow(r.run.id)).status).toBe('planning');
  });

  it('a cancel while it waits ends the run and withdraws the question', async () => {
    const r = await askingRun(pause);
    await cancelRun(deps, r.user.id, toApiId('run', r.run.id));
    await runJobsUntilIdle(deps);
    expect((await runRow(r.run.id)).status).toBe('cancelled');
    const [q] = await deps.db.select().from(questions).where(eq(questions.id, r.ids[0]!));
    expect(q!.status).toBe('withdrawn');
  });
});

/** Gives the run's newest sandbox a known run token. */
async function newestToken(runId: string) {
  const token = newRunToken();
  const newest = (await sandboxesOf(runId)).at(-1)!;
  await deps.db
    .update(sandboxes)
    .set({ runTokenHash: hashToken(token) })
    .where(eq(sandboxes.id, newest.id));
  return token;
}
