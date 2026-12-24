import {
  notifications,
  runEvents,
  runs,
  sandboxes,
  tasks,
  withTx,
  type RunStatus,
} from '@graph-execution-cloud/db';
import { and, asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createTestDeps, type TestDeps } from '../../test/helpers.js';
import { seedRun, seedSandbox } from '../../test/runs.js';
import { buildApp } from '../app.js';
import {
  recoverRun,
  SIGN_IN_AGAIN_TEXT,
} from '../modules/sandboxes/recovery.js';
import { checkpointKey } from './handlers/checkpoint-saved.js';

/** Hello and the runner calls after a recovery (PRD 7.13). */

let deps: TestDeps;
let app: FastifyInstance;

const NOW = new Date('2026-11-20T10:00:00Z');

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await deps?.close();
});
beforeEach(() => deps.clock.set(NOW));

const call = (
  token: string,
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown,
) =>
  app.inject({
    method,
    url: `/runner/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

const runOf = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;

/**
 * A run in `status` whose generation 1 said hello and reported a checkpoint saved in
 * `checkpointPhase`, with one merged and one running task, then recovered: generation 2 exists.
 */
async function recovered(
  opts: {
    accessMode?: 'api_key' | 'subscription';
    status?: RunStatus;
    checkpointPhase?: string | null;
    /** The checkpoint's merged tasks; left out, the event doesn't say (an older runner). */
    checkpointMerged?: string[];
  } = {},
) {
  const seeded = await seedRun(deps, {
    accessMode: opts.accessMode ?? 'api_key',
    status: opts.status ?? 'running',
  });
  const runId = seeded.run.id;
  const gen1 = await seedSandbox(deps, runId, { status: 'running' });
  await deps.db.insert(tasks).values(
    (['merged', 'running'] as const).map((state, i) => ({
      runId,
      runRepoId: seeded.runRepo.id,
      seq: i + 1,
      engineTaskId: `t${i + 1}`,
      title: `Task ${i + 1}`,
      spec: 'Do it',
      state,
      provider: 'claude',
    })),
  );
  if (opts.checkpointPhase !== null) {
    const res = await call(gen1.token, 'POST', '/events', {
      seq: 1,
      events: [
        {
          type: 'checkpoint_saved',
          key: checkpointKey(runId),
          reason: 'periodic',
          phase: opts.checkpointPhase ?? 'running',
          savedAt: NOW.toISOString(),
          ...(opts.checkpointMerged
            ? { mergedEngineTaskIds: opts.checkpointMerged }
            : {}),
        },
      ],
    });
    expect(res.statusCode).toBe(200);
  }
  await withTx(deps.db, (tx) => recoverRun(tx, deps, runId, 'sandbox_lost'));
  const gen2 = await seedSandbox(deps, runId, { generation: 2 });
  return { ...seeded, gen1, gen2 };
}

describe('hello after a recovery', () => {
  it('refuses generation 1’s token once generation 2 exists: 410 stale_sandbox everywhere', async () => {
    const { gen1, gen2 } = await recovered();
    for (const [method, url, body] of [
      ['POST', '/hello', { generation: 1 }],
      ['POST', '/events', { seq: 2, events: [] }],
      ['GET', '/commands?wait=0', undefined],
      ['POST', '/uploads', { kind: 'checkpoint' }],
    ] as const) {
      const res = await call(gen1.token, method, url, body);
      expect(res.statusCode, url).toBe(410);
      expect(res.json().error.code).toBe('stale_sandbox');
    }
    expect(
      (await call(gen2.token, 'POST', '/hello', { generation: 2 })).statusCode,
    ).toBe(200);
  });

  it('API key run: returns the checkpoint and merged tasks, and goes back to its status; compute follows its slice sandboxes', async () => {
    const { run, gen2 } = await recovered();
    expect((await runOf(run.id)).status).toBe('recovering');
    expect((await runOf(run.id)).checkpointRef).toBe(checkpointKey(run.id));

    const res = await call(gen2.token, 'POST', '/hello', { generation: 2 });
    expect(res.statusCode).toBe(200);
    const config = res.json();
    expect(config.generation).toBe(2);
    expect(config.restore.checkpointUrl).toMatch(
      /checkpoint\.tar\.gz\?method=GET/,
    );
    expect(config.restore.mergedEngineTaskIds).toEqual(['t1']);

    const r = await runOf(run.id);
    expect(r.status).toBe('running');
    // An API key run counts while a slice sandbox builds (R9): none does here.
    expect(r.computeCountingSince).toBeNull();
    const rows = await deps.db
      .select()
      .from(tasks)
      .where(eq(tasks.runId, run.id))
      .orderBy(asc(tasks.seq));
    expect(rows.map((t) => [t.state, t.attempt])).toEqual([
      ['merged', 1],
      ['not_started', 2],
    ]);
    const [s] = await deps.db
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.id, gen2.sandbox.id));
    expect(s!.status).toBe('running');
    expect(s!.lastSeenAt).toEqual(NOW);
  });

  it('keeps a merged task the checkpoint holds', async () => {
    const { run, gen2 } = await recovered({ checkpointMerged: ['t1'] });
    expect((await runOf(run.id)).checkpointMergedTaskIds).toEqual(['t1']);

    const res = await call(gen2.token, 'POST', '/hello', { generation: 2 });
    expect(res.json().restore.mergedEngineTaskIds).toEqual(['t1']);
    const rows = await deps.db
      .select()
      .from(tasks)
      .where(eq(tasks.runId, run.id))
      .orderBy(asc(tasks.seq));
    expect(rows.map((t) => [t.state, t.attempt])).toEqual([
      ['merged', 1],
      ['not_started', 2],
    ]);
  });

  it('runs again a task reported merged after the last checkpoint: its work was lost with the sandbox', async () => {
    // t1's `merged` reached the server, but the sandbox died before the checkpoint holding it was saved.
    const { run, gen2 } = await recovered({ checkpointMerged: [] });

    const rows = await deps.db
      .select()
      .from(tasks)
      .where(eq(tasks.runId, run.id))
      .orderBy(asc(tasks.seq));
    expect(rows.map((t) => [t.state, t.attempt, t.finishedAt])).toEqual([
      ['not_started', 2, null],
      ['not_started', 2, null],
    ]);
    const events = await deps.db
      .select()
      .from(runEvents)
      .where(
        and(eq(runEvents.runId, run.id), eq(runEvents.taskId, rows[0]!.id)),
      );
    expect(events.map((e) => [e.type, e.data])).toContainEqual([
      'task.state',
      { from: 'merged', to: 'not_started' },
    ]);

    // The new sandbox isn't told t1 is done, and its `running` is accepted.
    const res = await call(gen2.token, 'POST', '/hello', { generation: 2 });
    expect(res.json().restore.mergedEngineTaskIds).toEqual([]);
    const ev = await call(gen2.token, 'POST', '/events', {
      seq: 1,
      events: [
        {
          type: 'task_state',
          engineTaskId: 't1',
          state: 'running',
          summary: null,
        },
      ],
    });
    expect(ev.statusCode).toBe(200);
    const [t1] = await deps.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, rows[0]!.id));
    expect(t1!.state).toBe('running');
  });

  it('resumes no later than the phase the checkpoint was saved in', async () => {
    const { run, gen2 } = await recovered({ checkpointPhase: 'planning' });
    expect(
      (await call(gen2.token, 'POST', '/hello', { generation: 2 })).statusCode,
    ).toBe(200);
    expect((await runOf(run.id)).status).toBe('planning');
  });

  it('starts over from setting_up without a checkpoint', async () => {
    const { run, gen2 } = await recovered({ checkpointPhase: null });
    const res = await call(gen2.token, 'POST', '/hello', { generation: 2 });
    expect(res.json().restore).toBeNull();
    expect((await runOf(run.id)).status).toBe('setting_up');
  });

  it('subscription run: signs in again (notified), then goes back to its status on signed_in', async () => {
    const { run, user, gen2 } = await recovered({ accessMode: 'subscription' });
    const res = await call(gen2.token, 'POST', '/hello', { generation: 2 });
    expect(res.statusCode).toBe(200);
    let r = await runOf(run.id);
    expect(r.status).toBe('signing_in');
    // The sign-in window starts at the first link; the link is due within 10 minutes (run-retry PRD §7.11).
    expect(r.signInExpiresAt).toBeNull();
    expect(r.signInLinkDueAt).toEqual(new Date(NOW.getTime() + 10 * 60_000));
    expect(r.computeCountingSince).toBeNull();
    const notes = await deps.db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, user.id));
    expect(notes.map((n) => [n.kind, n.text])).toEqual([
      ['sign_in_needed', SIGN_IN_AGAIN_TEXT],
    ]);

    expect(
      (
        await call(gen2.token, 'POST', '/events', {
          seq: 1,
          events: [{ type: 'signed_in' }],
        })
      ).statusCode,
    ).toBe(200);
    r = await runOf(run.id);
    expect(r.status).toBe('running');
    expect(r.signInExpiresAt).toBeNull();
    // A Claude subscription run builds in slice sandboxes (R6): compute counts while one builds, and none does.
    expect(r.computeCountingSince).toBeNull();
  });

  it('a new subscription run goes from signing_in to setting_up on signed_in', async () => {
    const seeded = await seedRun(deps, { accessMode: 'subscription' });
    const { token } = await seedSandbox(deps, seeded.run.id);
    await call(token, 'POST', '/hello', { generation: 1 });
    expect((await runOf(seeded.run.id)).status).toBe('signing_in');
    await call(token, 'POST', '/events', {
      seq: 1,
      events: [{ type: 'signed_in' }],
    });
    const r = await runOf(seeded.run.id);
    expect(r.status).toBe('setting_up');
    expect(r.computeCountingSince).toBeNull();
  });
});

describe('the runner config', () => {
  it("sends the run's own slicePrs and prSize", async () => {
    const seeded = await seedRun(deps);
    await deps.db
      .update(runs)
      .set({ slicePrs: false, prSize: 'bigger' })
      .where(eq(runs.id, seeded.run.id));
    const { token } = await seedSandbox(deps, seeded.run.id);
    const res = await call(token, 'POST', '/hello', { generation: 1 });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ slicePrs: false, prSize: 'bigger' });
  });
});

describe('the runner version (R6)', () => {
  const runnerVersionOf = async (id: string) =>
    (
      await deps.db
        .select({ runnerVersion: sandboxes.runnerVersion })
        .from(sandboxes)
        .where(eq(sandboxes.id, id))
    )[0]!.runnerVersion;

  it('stores the version a runner sends in hello on its sandbox', async () => {
    const seeded = await seedRun(deps);
    const { sandbox, token } = await seedSandbox(deps, seeded.run.id);
    const res = await call(token, 'POST', '/hello', {
      generation: 1,
      runnerVersion: '0.0.1',
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await runnerVersionOf(sandbox.id)).toBe('0.0.1');
  });

  it('accepts a hello without a version (an older runner) and leaves the column null', async () => {
    const seeded = await seedRun(deps);
    const { sandbox, token } = await seedSandbox(deps, seeded.run.id);
    const res = await call(token, 'POST', '/hello', { generation: 1 });
    expect(res.statusCode, res.body).toBe(200);
    expect(await runnerVersionOf(sandbox.id)).toBeNull();
  });

  it('refuses an empty or too-long version with a 400', async () => {
    const seeded = await seedRun(deps);
    const { sandbox, token } = await seedSandbox(deps, seeded.run.id);
    for (const runnerVersion of ['', 'x'.repeat(65)]) {
      const res = await call(token, 'POST', '/hello', {
        generation: 1,
        runnerVersion,
      });
      expect(res.statusCode, res.body).toBe(400);
    }
    expect(await runnerVersionOf(sandbox.id)).toBeNull();
  });
});
