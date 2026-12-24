import { runEvents, tasks } from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { SEED_SECRET_VALUE, seedRun, seedSandbox } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import { RUN_EVENTS_CHANNEL } from '../../modules/events/service.js';
import { PROGRESS_EVENT } from '../../modules/runs/service.js';
import { taskTransitionAllowed } from '../../modules/runs/tasks.js';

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

/** A seeded run with two planned tasks (2 depends on 1), and its sandbox token. */
async function plannedRun() {
  const seeded = await seedRun(deps);
  const { token } = await seedSandbox(deps, seeded.run.id);
  await app.inject({
    method: 'POST',
    url: '/runner/v1/hello',
    headers: { authorization: `Bearer ${token}` },
    payload: { generation: 1 },
  });
  const planned = ['1', '2'].map((id) => ({
    engineTaskId: id,
    runRepoId: seeded.runRepo.id,
    title: `Task ${id}`,
    spec: `Spec ${id}`,
    dependsOn: id === '1' ? [] : ['1'],
  }));
  await send(token, [
    { type: 'tasks_planned', tasks: planned, replaces: false },
  ]);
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

const taskOf = async (runId: string, engineTaskId: string) =>
  (
    await deps.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.runId, runId), eq(tasks.engineTaskId, engineTaskId)))
  )[0]!;
const stateEvents = async (runId: string) =>
  (await deps.db.select().from(runEvents).where(eq(runEvents.runId, runId)))
    .filter((e) => e.type === 'task.state')
    .map((e) => e.data);
const state = (
  engineTaskId: string,
  s: string,
  over: Record<string, unknown> = {},
) => ({
  type: 'task_state',
  engineTaskId,
  state: s,
  summary: null,
  ...over,
});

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

describe('task_state', () => {
  it('sets started_at, finished_at and the summary (redacted), and writes task.state events', async () => {
    const r = await plannedRun();
    deps.clock.advance(1000);
    const started = deps.clock.now();
    await send(r.token, [
      state('1', 'running'),
      {
        type: 'task_activity',
        engineTaskId: '1',
        activity: 'running `npm test`',
      },
    ]);
    expect(await taskOf(r.run.id, '1')).toMatchObject({
      state: 'running',
      startedAt: started,
      finishedAt: null,
      activity: 'running `npm test`',
    });

    deps.clock.advance(5000);
    await send(r.token, [state('1', 'validating')]);
    expect(await taskOf(r.run.id, '1')).toMatchObject({
      state: 'validating',
      activity: null,
      startedAt: started,
    });
    await send(r.token, [
      state('1', 'merging'),
      state('1', 'merged', {
        summary: `Used ${SEED_SECRET_VALUE} to add the file.`,
      }),
    ]);
    const done = await taskOf(r.run.id, '1');
    expect(done).toMatchObject({
      state: 'merged',
      summary: 'Used •••• to add the file.',
      finishedAt: deps.clock.now(),
    });
    expect(await stateEvents(r.run.id)).toEqual([
      { from: 'not_started', to: 'running' },
      { from: 'running', to: 'validating' },
      { from: 'validating', to: 'merging' },
      { from: 'merging', to: 'merged' },
    ]);
    const ev = (
      await deps.db
        .select()
        .from(runEvents)
        .where(eq(runEvents.runId, r.run.id))
    ).find((e) => e.type === 'task.state');
    expect(ev?.taskId).toBe(done.id);
  });

  it('ignores a change that isn’t allowed, and an unknown task', async () => {
    const r = await plannedRun();
    await send(r.token, [state('2', 'merged'), state('nope', 'running')]);
    expect(await taskOf(r.run.id, '2')).toMatchObject({
      state: 'not_started',
      finishedAt: null,
    });
    expect(await stateEvents(r.run.id)).toEqual([]);

    await send(r.token, [
      state('2', 'running'),
      state('2', 'not_done'),
      state('2', 'running'),
    ]);
    expect(await taskOf(r.run.id, '2')).toMatchObject({ state: 'not_done' });
    // A recovery restarts it with a higher attempt.
    await send(r.token, [state('2', 'running', { attempt: 2 })]);
    expect(await taskOf(r.run.id, '2')).toMatchObject({
      state: 'running',
      attempt: 2,
      finishedAt: null,
    });
  });

  it('follows the transition table', () => {
    expect(taskTransitionAllowed('not_started', 'running', false)).toBe(true);
    expect(taskTransitionAllowed('running', 'merged', false)).toBe(false);
    expect(taskTransitionAllowed('escalated', 'dropped', false)).toBe(true);
    expect(taskTransitionAllowed('merged', 'running', false)).toBe(false);
    expect(taskTransitionAllowed('merged', 'running', true)).toBe(true);
    expect(taskTransitionAllowed('dropped', 'merged', true)).toBe(false);
    // A retry (run-retry PRD §7.4): not done goes back to not started; dropped stays final.
    expect(taskTransitionAllowed('not_done', 'not_started', false)).toBe(true);
    expect(taskTransitionAllowed('dropped', 'not_started', false)).toBe(false);
    expect(taskTransitionAllowed('not_done', 'running', true)).toBe(true);
  });

  it('a retried not-done task goes back to not started, keeping started_at and clearing finished_at', async () => {
    const r = await plannedRun();
    const started = deps.clock.now();
    await send(r.token, [state('1', 'running')]);
    deps.clock.advance(5000);
    await send(r.token, [state('1', 'not_done')]);
    expect(await taskOf(r.run.id, '1')).toMatchObject({ finishedAt: deps.clock.now() });
    await send(r.token, [state('1', 'not_started'), state('2', 'dropped'), state('2', 'not_started')]);
    expect(await taskOf(r.run.id, '1')).toMatchObject({
      state: 'not_started',
      startedAt: started,
      finishedAt: null,
    });
    expect(await taskOf(r.run.id, '2')).toMatchObject({ state: 'dropped' });
  });
});

describe('task_activity steps', () => {
  it('keep the latest step and add one Activity entry per change', async () => {
    const r = await plannedRun();
    await send(r.token, [state('1', 'running')]);
    const step = (s: string) =>
      ({
        type: 'task_activity',
        engineTaskId: '1',
        activity: s,
        step: s,
      }) as const;
    await send(r.token, [
      step('Coding'),
      step('Coding'),
      step('Running the checks round 1'),
    ]);
    expect((await taskOf(r.run.id, '1')).step).toBe('Running the checks round 1');
    const rows = await deps.db
      .select()
      .from(runEvents)
      .where(
        and(eq(runEvents.runId, r.run.id), eq(runEvents.type, PROGRESS_EVENT)),
      );
    const messages = rows.map((x) => (x.data as { message: string }).message);
    expect(messages.filter((m) => m.endsWith(': Coding'))).toHaveLength(1);
    expect(
      messages.filter((m) => m.endsWith(': Running the checks round 1')),
    ).toHaveLength(1);
  });
});

describe('task_activity and task_diff', () => {
  it('update the row and notify the run’s listeners', async () => {
    const r = await plannedRun();
    await send(r.token, [state('1', 'running')]);

    let changed = nextChange(r.run.id);
    const long = `Using ${SEED_SECRET_VALUE} ${'x'.repeat(400)}`;
    await send(r.token, [
      { type: 'task_activity', engineTaskId: '1', activity: long },
    ]);
    await changed;
    const activity = (await taskOf(r.run.id, '1')).activity!;
    expect(activity).toHaveLength(300);
    expect(activity.startsWith('Using •••• x')).toBe(true);

    changed = nextChange(r.run.id);
    const files = Array.from({ length: 600 }, (_, i) => ({
      path: `f${i}.ts`,
      added: 1,
      deleted: 0,
    }));
    await send(r.token, [
      {
        type: 'task_diff',
        engineTaskId: '1',
        linesAdded: 600,
        linesDeleted: 3,
        files,
      },
    ]);
    await changed;
    const row = await taskOf(r.run.id, '1');
    expect(row).toMatchObject({ linesAdded: 600, linesDeleted: 3 });
    expect(row.diffFiles).toHaveLength(500);
    expect((row.diffFiles as unknown[])[0]).toEqual({
      path: 'f0.ts',
      added: 1,
      deleted: 0,
    });
  });
});

describe('task_failure', () => {
  it('stores the cause (redacted) and the verdict, the latest one winning, and notifies', async () => {
    const r = await plannedRun();
    await send(r.token, [state('1', 'running'), state('1', 'not_done')]);
    expect(await taskOf(r.run.id, '1')).toMatchObject({
      failureCause: null,
      retryVerdict: null,
    });

    const changed = nextChange(r.run.id);
    await send(r.token, [
      {
        type: 'task_failure',
        engineTaskId: '1',
        cause: 'Tests kept failing',
        verdict: 'unclear',
      },
      {
        type: 'task_failure',
        engineTaskId: '1',
        cause: `The key ${SEED_SECRET_VALUE} was refused`,
        verdict: 'likely_to_work',
      },
    ]);
    await changed;
    expect(await taskOf(r.run.id, '1')).toMatchObject({
      failureCause: 'The key •••• was refused',
      retryVerdict: 'likely_to_work',
    });

    await send(r.token, [
      {
        type: 'task_failure',
        engineTaskId: '2',
        cause: 'No summary verdict',
        verdict: null,
      },
    ]);
    expect(await taskOf(r.run.id, '2')).toMatchObject({
      failureCause: 'No summary verdict',
      retryVerdict: null,
    });
  });

  it('keeps the cause when an AI-failed task restarts at the same attempt (not_started)', async () => {
    const r = await plannedRun();
    await send(r.token, [state('1', 'running', { attempt: 1 }), state('1', 'not_done', { attempt: 1 })]);
    const cause = 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}';
    await send(r.token, [
      { type: 'task_failure', engineTaskId: '1', cause, verdict: 'likely_to_work' },
      state('1', 'not_started', { attempt: 1 }),
    ]);
    expect(await taskOf(r.run.id, '1')).toMatchObject({
      state: 'not_started',
      attempt: 1,
      failureCause: cause,
    });
    // The provider answered again and the retry merged: the 429 no longer applies.
    await send(r.token, [
      state('1', 'running', { attempt: 1 }),
      state('1', 'validating', { attempt: 1 }),
      state('1', 'merging', { attempt: 1 }),
      state('1', 'merged', { attempt: 1 }),
    ]);
    expect(await taskOf(r.run.id, '1')).toMatchObject({
      state: 'merged',
      failureCause: null,
      retryVerdict: null,
    });
  });

  it('skips an unknown task', async () => {
    const r = await plannedRun();
    await send(r.token, [
      {
        type: 'task_failure',
        engineTaskId: '9',
        cause: 'Fake failure',
        verdict: 'likely_to_work',
      },
    ]);
    for (const id of ['1', '2'])
      expect((await taskOf(r.run.id, id)).failureCause).toBeNull();
  });
});

describe('task_transcript', () => {
  it('stores a key under the run’s prefix and refuses any other', async () => {
    const r = await plannedRun();
    const other = await plannedRun();
    await send(r.token, [
      {
        type: 'task_transcript',
        engineTaskId: '1',
        key: `runs/${other.run.id}/transcripts/1.jsonl`,
      },
      {
        type: 'task_transcript',
        engineTaskId: '2',
        key: `runs/${r.run.id}/checkpoint.tar.gz`,
      },
    ]);
    expect((await taskOf(r.run.id, '1')).transcriptRef).toBeNull();
    expect((await taskOf(r.run.id, '2')).transcriptRef).toBeNull();
    await send(r.token, [
      {
        type: 'task_transcript',
        engineTaskId: '1',
        key: `runs/${r.run.id}/transcripts/1.jsonl`,
      },
    ]);
    expect((await taskOf(r.run.id, '1')).transcriptRef).toBe(
      `runs/${r.run.id}/transcripts/1.jsonl`,
    );
  });
});
