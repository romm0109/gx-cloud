import { randomUUID } from 'node:crypto';
import {
  runEvents,
  runnerCommands,
  runs,
  sandboxes,
  slices,
  tasks,
  usageDays,
  withTx,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  runJobsUntilIdle,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { openQuestionRow } from '../../../test/deadlines.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { seedGrant } from '../../../test/usage.js';
import { buildApp } from '../../app.js';
import { answerQuestions } from '../questions/service.js';
import { getRunDetail } from '../runs/service.js';
import { insertSandboxRow } from './jobs.js';
import { pauseSandbox, resumeSandbox } from './pause-jobs.js';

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
const sandboxRow = async (runId: string) =>
  (
    await deps.db.select().from(sandboxes).where(eq(sandboxes.runId, runId))
  )[0]!;
const pendingCommands = async (runId: string) =>
  (
    await deps.db
      .select()
      .from(runnerCommands)
      .where(
        and(eq(runnerCommands.runId, runId), isNull(runnerCommands.ackedAt)),
      )
  ).map((c) => c.type);

/**
 * A running run in a memory sandbox, counting compute since TEST_START_TIME. A Codex subscription
 * run: it builds in its main sandbox (other runs build in slice sandboxes, R4).
 */
async function runningRun() {
  const seeded = await seedRun(deps);
  await deps.db
    .update(runs)
    .set({ accessMode: 'subscription', provider: 'codex' })
    .where(eq(runs.id, seeded.run.id));
  const { token, sandbox } = await seedSandbox(deps, seeded.run.id);
  const { providerId } = await deps.sandboxes.create({
    runId: seeded.run.id,
    generation: 1,
    env: {},
    allowOut: [],
    maxLifetimeSeconds: 60,
    resources: { cpu: 2048, memoryMb: 4096, diskGb: 20 },
  });
  await deps.db
    .update(sandboxes)
    .set({ providerSandboxId: providerId })
    .where(eq(sandboxes.id, sandbox.id));
  const hello = await app.inject({
    method: 'POST',
    url: '/runner/v1/hello',
    headers: { authorization: `Bearer ${token}` },
    payload: { generation: 1 },
  });
  expect(hello.statusCode, hello.body).toBe(200);
  await send(token, [
    { type: 'phase', phase: 'planning' },
    { type: 'phase', phase: 'running' },
  ]);
  return { ...seeded, token, providerId };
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

/** The runner asked a question at minute 10 and went idle. */
async function idleWithQuestion(r: Awaited<ReturnType<typeof runningRun>>) {
  const questionId = randomUUID();
  deps.clock.set(at(10));
  await send(r.token, [question(questionId), { type: 'idle' }]);
  return questionId;
}

const checkpointSaved = (runId: string) => ({
  type: 'checkpoint_saved',
  key: `runs/${runId}/checkpoint.tar.gz`,
  reason: 'pause',
});

describe('pause and resume', () => {
  it('prepare_pause is only for the sandbox that went idle: its replacement gets its own', async () => {
    const r = await runningRun();
    await idleWithQuestion(r);
    const lost = await sandboxRow(r.run.id);
    await deps.db.update(sandboxes).set({ status: 'lost' }).where(eq(sandboxes.id, lost.id));
    const next = await seedSandbox(deps, r.run.id, { generation: 2, status: 'running' });
    const polled = async () =>
      (
        await app.inject({
          method: 'GET',
          url: '/runner/v1/commands?wait=0',
          headers: { authorization: `Bearer ${next.token}` },
        })
      )
        .json()
        .commands.map((c: { type: string }) => c.type);
    expect(await polled()).toEqual([]);
    await send(next.token, [{ type: 'idle' }]);
    expect(await polled()).toEqual(['prepare_pause']);
  });

  it('idle with an open question → prepare_pause → checkpoint_saved → pause_sandbox pauses the sandbox', async () => {
    const r = await runningRun();
    expect((await runRow(r.run.id)).computeCountingSince).toEqual(
      TEST_START_TIME,
    );
    await idleWithQuestion(r);

    expect(await runRow(r.run.id)).toMatchObject({
      computeUsedMs: 10 * MIN,
      computeCountingSince: null,
    });
    expect(await pendingCommands(r.run.id)).toEqual(['prepare_pause']);
    // A second idle doesn't ask twice.
    await send(r.token, [{ type: 'idle' }]);
    expect(await pendingCommands(r.run.id)).toEqual(['prepare_pause']);

    await send(r.token, [checkpointSaved(r.run.id)]);
    expect((await runRow(r.run.id)).checkpointRef).toBe(
      `runs/${r.run.id}/checkpoint.tar.gz`,
    );
    await runJobsUntilIdle(deps);

    expect((await sandboxRow(r.run.id)).status).toBe('paused');
    expect(await deps.sandboxes.state(r.providerId)).toBe('paused');
    const types = (
      await deps.db
        .select()
        .from(runEvents)
        .where(eq(runEvents.runId, r.run.id))
    ).map((e) => e.type);
    expect(types).toContain('sandbox.paused');
    expect(types).toContain('compute.paused');

    // Twice is safe: nothing more happens.
    const pauses = deps.fakes.sandboxes.calls.filter(
      (c) => c.method === 'pause',
    ).length;
    await pauseSandbox({ runId: r.run.id }, deps);
    expect(
      deps.fakes.sandboxes.calls.filter((c) => c.method === 'pause').length,
    ).toBe(pauses);
  });

  it('the run is waiting_for_you only while every task is blocked on an open question (R8)', async () => {
    const r = await runningRun();
    // Questions open, work goes on: still running.
    const questionId = randomUUID();
    deps.clock.set(at(10));
    await send(r.token, [question(questionId)]);
    expect((await runRow(r.run.id)).status).toBe('running');
    // Nothing can progress: waiting for the user.
    await send(r.token, [{ type: 'idle' }]);
    expect((await runRow(r.run.id)).status).toBe('waiting_for_you');
    // Answered before the pause: running again.
    deps.clock.set(at(12));
    await answerQuestions(deps, r.user.id, [{ questionId, optionId: 'pg' }], 'web');
    expect(await runRow(r.run.id)).toMatchObject({ status: 'running', computeCountingSince: at(12) });
  });

  it('idle without an open question is ignored', async () => {
    const r = await runningRun();
    deps.clock.set(at(10));
    await send(r.token, [{ type: 'idle' }]);
    expect((await runRow(r.run.id)).computeCountingSince).toEqual(
      TEST_START_TIME,
    );
    expect(await pendingCommands(r.run.id)).toEqual([]);
  });

  it('skips the pause when the answer comes first, and compute counts again', async () => {
    const r = await runningRun();
    const questionId = await idleWithQuestion(r);
    await send(r.token, [checkpointSaved(r.run.id)]);

    deps.clock.set(at(12));
    await answerQuestions(
      deps,
      r.user.id,
      [{ questionId, optionId: 'pg' }],
      'web',
    );
    await runJobsUntilIdle(deps);

    expect((await sandboxRow(r.run.id)).status).toBe('running');
    expect(await deps.sandboxes.state(r.providerId)).toBe('running');
    expect(
      deps.fakes.sandboxes.calls.some(
        (c) => c.method === 'pause' && c.args[0] === r.providerId,
      ),
    ).toBe(false);
    expect(await runRow(r.run.id)).toMatchObject({
      computeUsedMs: 10 * MIN,
      computeCountingSince: at(12),
    });
  });

  it('does not count a run answered after the balance ran out, and sends no hard_stop', async () => {
    const r = await runningRun();
    const questionId = await idleWithQuestion(r);
    // While it waited, the user's other work used up the 8 granted hours.
    await seedGrant(deps, r.user.id, 8 * 60 * MIN);
    await deps.db
      .update(usageDays)
      .set({ ms: 8 * 60 * MIN })
      .where(eq(usageDays.runId, r.run.id));

    deps.clock.set(at(12));
    await answerQuestions(
      deps,
      r.user.id,
      [{ questionId, optionId: 'pg' }],
      'web',
    );
    await runJobsUntilIdle(deps);

    expect((await runRow(r.run.id)).computeCountingSince).toBeNull();
    const stops = await deps.db
      .select()
      .from(runnerCommands)
      .where(
        and(
          eq(runnerCommands.runId, r.run.id),
          eq(runnerCommands.type, 'hard_stop'),
        ),
      );
    expect(stops).toEqual([]);
  });

  it('resumes a paused sandbox after an answer, and compute counts again', async () => {
    const r = await runningRun();
    const questionId = await idleWithQuestion(r);
    await send(r.token, [checkpointSaved(r.run.id)]);
    await runJobsUntilIdle(deps);
    expect((await sandboxRow(r.run.id)).status).toBe('paused');

    // Paused for an hour: none of it counts.
    deps.clock.set(at(70));
    const detail = await getRunDetail(
      deps,
      r.user.id,
      toApiId('run', r.run.id),
    );
    expect(detail.paused).toBe(true);
    expect(detail.compute).toEqual({
      usedMs: 10 * MIN,
      counting: false,
    });
    expect((await runRow(r.run.id)).computeUsedMs).toBe(10 * MIN);

    await answerQuestions(
      deps,
      r.user.id,
      [{ questionId, optionId: 'redis' }],
      'agent',
    );
    expect((await runRow(r.run.id)).computeCountingSince).toBeNull();
    await runJobsUntilIdle(deps);

    expect((await sandboxRow(r.run.id)).status).toBe('running');
    expect(await deps.sandboxes.state(r.providerId)).toBe('running');
    expect(await runRow(r.run.id)).toMatchObject({
      computeUsedMs: 10 * MIN,
      computeCountingSince: at(70),
    });
    expect(await pendingCommands(r.run.id)).toContain('answers');

    // Twice is safe.
    await resumeSandbox({ runId: r.run.id }, deps);
    expect(
      deps.fakes.sandboxes.calls.filter((c) => c.method === 'resume').length,
    ).toBe(1);
  });

  it('retries a failed provider call without changing the state', async () => {
    const r = await runningRun();
    await idleWithQuestion(r);
    await send(r.token, [checkpointSaved(r.run.id)]);
    const original = deps.sandboxes.pause.bind(deps.sandboxes);
    deps.sandboxes.pause = async () => {
      throw new Error('platform down');
    };
    try {
      await expect(pauseSandbox({ runId: r.run.id }, deps)).rejects.toThrow(
        'platform down',
      );
    } finally {
      deps.sandboxes.pause = original;
    }
    expect((await sandboxRow(r.run.id)).status).toBe('running');
    await pauseSandbox({ runId: r.run.id }, deps);
    expect((await sandboxRow(r.run.id)).status).toBe('paused');
  });

  it.each(['running', 'paused'] as const)(
    'an answer while the only slice waits for a sandbox slot (main sandbox %s) starts no compute; it counts once the slice builds',
    async (main) => {
      const r = await seedRun(deps, { status: 'running' });
      const { sandbox } = await seedSandbox(deps, r.run.id);
      const { providerId } = await deps.sandboxes.create({
        runId: r.run.id,
        generation: 1,
        env: {},
        allowOut: [],
        maxLifetimeSeconds: 60,
        resources: { cpu: 2048, memoryMb: 4096, diskGb: 20 },
      });
      await deps.db
        .update(sandboxes)
        .set({ status: main, providerSandboxId: providerId })
        .where(eq(sandboxes.id, sandbox.id));
      const [slice] = await deps.db
        .insert(slices)
        .values({ runId: r.run.id, seq: 1, title: 'S1', summary: 's', state: 'recovering' })
        .returning();
      const box = (generation: number) => ({
        runId: r.run.id,
        generation,
        job: 'slice' as const,
        sliceId: slice!.id,
      });
      // Its sandbox was lost; no replacement was granted yet.
      await withTx(deps.db, (tx) => insertSandboxRow(tx, deps, box(1)));
      await deps.db
        .update(sandboxes)
        .set({ status: 'lost' })
        .where(eq(sandboxes.sliceId, slice!.id));
      const answerOne = async () => {
        const q = await openQuestionRow(deps, r.run.id);
        await answerQuestions(deps, r.user.id, [{ questionId: q.id, optionId: 'pg' }], 'web');
        await resumeSandbox({ runId: r.run.id }, deps);
      };
      await answerOne();
      expect(await runRow(r.run.id)).toMatchObject({
        status: 'running',
        computeCountingSince: null,
      });

      await withTx(deps.db, (tx) => insertSandboxRow(tx, deps, box(2)));
      await deps.db
        .update(slices)
        .set({ state: 'running' })
        .where(eq(slices.id, slice!.id));
      await answerOne();
      expect((await runRow(r.run.id)).computeCountingSince).toEqual(TEST_START_TIME);
    },
  );
});

describe('finished', () => {
  it('stops compute, marks notDone tasks not_done and keeps the compute_limit reason', async () => {
    const r = await runningRun();
    await send(r.token, [
      {
        type: 'tasks_planned',
        replaces: false,
        tasks: [
          {
            engineTaskId: '1',
            runRepoId: r.runRepo.id,
            title: 'One',
            spec: 's',
            dependsOn: [],
          },
          {
            engineTaskId: '2',
            runRepoId: r.runRepo.id,
            title: 'Two',
            spec: 's',
            dependsOn: ['1'],
          },
        ],
      },
    ]);
    deps.clock.set(at(30));
    await send(r.token, [
      {
        type: 'finished',
        outcome: 'partial',
        reason: 'compute_limit',
        notDone: ['2'],
        repos: [],
      },
    ]);
    const run = await runRow(r.run.id);
    expect(run).toMatchObject({
      status: 'opening_prs',
      endReason: 'compute_limit',
      computeUsedMs: 30 * MIN,
      computeCountingSince: null,
    });
    const states = (
      await deps.db.select().from(tasks).where(eq(tasks.runId, r.run.id))
    ).map((t) => [t.engineTaskId, t.state]);
    expect(states.sort()).toEqual([
      ['1', 'not_started'],
      ['2', 'not_done'],
    ]);
  });
});
