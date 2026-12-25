import { RunnerConfig } from '@graph-execution-cloud/contracts';
import {
  runEvents,
  runnerCommands,
  runs,
  sandboxes,
  slices,
  withTx,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../test/helpers.js';
import {
  SEED_SECRET_VALUE,
  SEED_SETUP,
  seedRun,
  seedSandbox,
} from '../../test/runs.js';
import { buildApp } from '../app.js';
import { sendCommand } from '../modules/runs/commands.js';
import { endRun } from '../modules/runs/service.js';
import { moveRun } from '../modules/runs/state.js';
import { EVENT_HANDLERS } from './handlers/index.js';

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

const call = (
  token: string | null,
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown,
) =>
  app.inject({
    method,
    url: `/runner/v1${url}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

/** A commands answer's extra fields for a run with no AI reset time, on the test clock. */
const NO_AI_LIMIT = { aiResetsAt: null, now: TEST_START_TIME.toISOString() };

const runOf = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const sandboxOf = async (id: string) =>
  (await deps.db.select().from(sandboxes).where(eq(sandboxes.id, id)))[0]!;

async function booted(opts: Parameters<typeof seedRun>[1] = {}) {
  const seeded = await seedRun(deps, opts);
  const { sandbox, token } = await seedSandbox(deps, seeded.run.id);
  return { ...seeded, sandbox, token };
}

describe('POST /runner/v1/hello', () => {
  it('moves an api_key run to setting_up and returns the config', async () => {
    const { run, runRepo, sandbox, token } = await booted();
    const res = await call(token, 'POST', '/hello', { generation: 1 });
    expect(res.statusCode).toBe(200);
    const config = RunnerConfig.parse(res.json());
    expect(config).toMatchObject({
      runId: toApiId('run', run.id),
      generation: 1,
      title: 'Seeded run',
      prd: run.prdText,
      prdPath: null,
      accessMode: 'api_key',
      autonomy: 'ask',
      taskApproval: false,
      limits: {
        agentsAtOnce: 3,
        answerWindowMs: 86_400_000,
      },
      restore: null,
      gateway: {
        anthropicBaseUrl: 'http://egress.test/anthropic',
        gitBaseUrl: 'http://egress.test/git',
        proxyUrl: 'http://egress.test:8081',
      },
    });
    expect(config.repos).toEqual([
      {
        runRepoId: runRepo.id,
        fullName: runRepo.fullName,
        baseBranch: 'main',
        baseSha: runRepo.baseSha,
        headBranch: runRepo.headBranch,
        savedSetup: {
          runtime: {},
          build: [],
          lint: [],
          env: {},
          secrets: [],
          ...SEED_SETUP,
        },
        baselineFailures: [],
        setupSource: null,
        secrets: { STRIPE_TEST_KEY: SEED_SECRET_VALUE },
        allowedHosts: ['registry.example.com'],
        reviewers: null,
      },
    ]);

    const r = await runOf(run.id);
    expect(r.status).toBe('setting_up');
    expect(r.computeCountingSince).toBeNull();
    const s = await sandboxOf(sandbox.id);
    expect(s.status).toBe('running');
    expect(s.lastSeenAt).toEqual(TEST_START_TIME);
  });

  it('serves the config of a run whose stored limits still have the old tasksPerRun', async () => {
    const { run, token } = await booted();
    // Runs started before the task limit was removed kept `tasksPerRun` in `runs.limits`.
    await deps.db
      .update(runs)
      .set({ limits: { ...(run.limits as object), tasksPerRun: 20 } })
      .where(eq(runs.id, run.id));
    const res = await call(token, 'POST', '/hello', { generation: 1 });
    expect(res.statusCode).toBe(200);
    expect(RunnerConfig.parse(res.json()).limits).toEqual({
      agentsAtOnce: 3,
      answerWindowMs: 86_400_000,
    });
  });

  it('moves a subscription run to signing_in with a link due in 10 minutes (the 30-minute window starts at the link)', async () => {
    const { run, token } = await booted({ accessMode: 'subscription' });
    const res = await call(token, 'POST', '/hello', { generation: 1 });
    expect(res.statusCode).toBe(200);
    expect(res.json().gateway.anthropicBaseUrl).toBeNull();
    const r = await runOf(run.id);
    expect(r.status).toBe('signing_in');
    expect(r.signInExpiresAt).toBeNull();
    expect(r.signInLinkDueAt).toEqual(
      new Date(TEST_START_TIME.getTime() + 10 * 60_000),
    );
    expect(r.computeCountingSince).toBeNull();
  });

  it('skips the sign-in with a stored login (CLAUDE_CODE_OAUTH_TOKEN): a subscription run goes to setting_up', async () => {
    deps.config.CLAUDE_CODE_OAUTH_TOKEN = 'sk-ant-oat01-stored';
    try {
      const { run, token } = await booted({ accessMode: 'subscription' });
      const res = await call(token, 'POST', '/hello', { generation: 1 });
      expect(res.statusCode).toBe(200);
      const r = await runOf(run.id);
      expect(r.status).toBe('setting_up');
      expect(r.signInLinkDueAt).toBeNull();
      expect(JSON.stringify(res.json())).not.toContain('sk-ant-oat01-stored');
    } finally {
      delete deps.config.CLAUDE_CODE_OAUTH_TOKEN;
    }
  });

  it('gives the main sandbox of a Claude subscription run the relay config, and its demo sandbox the relayed route', async () => {
    const { run, token } = await booted({ accessMode: 'subscription' });
    const main = RunnerConfig.parse(
      (await call(token, 'POST', '/hello', { generation: 1 })).json(),
    );
    expect(main.relay).toEqual({
      upstreamUrl: deps.config.ANTHROPIC_API_URL.replace(/\/+$/, ''),
    });
    expect(main.gateway.anthropicBaseUrl).toBeNull();
    const [slice] = await deps.db
      .insert(slices)
      .values({ runId: run.id, seq: 1, title: 'S1', summary: 'slice 1' })
      .returning();
    const demo = await seedSandbox(deps, run.id, {
      job: 'demo',
      sliceId: slice!.id,
    });
    const config = RunnerConfig.parse(
      (await call(demo.token, 'GET', '/config')).json(),
    );
    expect(config.relay).toBeNull();
    expect(config.gateway.anthropicBaseUrl).toBe(
      'http://egress.test/anthropic',
    );
  });

  it('keeps the main sandbox of a Claude subscription run after job_finished: it is the login relay', async () => {
    const { run, sandbox, token } = await booted({
      accessMode: 'subscription',
      status: 'running',
    });
    await deps.db
      .update(sandboxes)
      .set({ status: 'running' })
      .where(eq(sandboxes.id, sandbox.id));
    const res = await call(token, 'POST', '/events', {
      seq: 1,
      events: [{ type: 'job_finished' }],
    });
    expect(res.statusCode).toBe(200);
    const s = await sandboxOf(sandbox.id);
    expect(s.destroyedAt).toBeNull();
    expect(s.status).toBe('running');
    expect((await runOf(run.id)).status).toBe('running');
  });

  it('returns the checkpoint URL when restoring a later generation', async () => {
    const { run } = await seedRun(deps, { status: 'starting' });
    await seedSandbox(deps, run.id, { generation: 1, status: 'lost' });
    const { token } = await seedSandbox(deps, run.id, { generation: 2 });
    await deps.db
      .update(runs)
      .set({ checkpointRef: `runs/${run.id}/checkpoint.tar.gz` })
      .where(eq(runs.id, run.id));
    const res = await call(token, 'POST', '/hello', { generation: 2 });
    expect(res.statusCode).toBe(200);
    expect(res.json().restore.checkpointUrl).toMatch(
      /^http:\/\/api\.test\/storage\/runs\/.+checkpoint\.tar\.gz\?method=GET/,
    );
  });

  it('refuses a wrong generation, an older generation, a destroyed sandbox and an ended run with 410', async () => {
    const a = await booted();
    expect(
      (await call(a.token, 'POST', '/hello', { generation: 2 })).statusCode,
    ).toBe(410);

    const { token: newer } = await seedSandbox(deps, a.run.id, {
      generation: 2,
    });
    const old = await call(a.token, 'POST', '/hello', { generation: 1 });
    expect(old.statusCode).toBe(410);
    expect(old.json().error.code).toBe('stale_sandbox');
    expect(
      (await call(newer, 'POST', '/hello', { generation: 2 })).statusCode,
    ).toBe(200);

    const b = await booted();
    await deps.db
      .update(sandboxes)
      .set({ status: 'destroyed' })
      .where(eq(sandboxes.id, b.sandbox.id));
    expect((await call(b.token, 'GET', '/commands?wait=0')).statusCode).toBe(
      410,
    );

    const c = await booted();
    await withTx(deps.db, (tx) =>
      endRun(tx, deps, c.run.id, {
        status: 'cancelled',
        endReason: 'user_cancelled',
        endDetail: null,
      }),
    );
    expect(
      (await call(c.token, 'POST', '/events', { seq: 1, events: [] }))
        .statusCode,
    ).toBe(410);
  });

  it('refuses the agents’ token with 401: agents never reach the runner API', async () => {
    const seeded = await seedRun(deps);
    const { agentToken } = await seedSandbox(deps, seeded.run.id);
    const res = await call(agentToken, 'POST', '/hello', { generation: 1 });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('invalid_run_token');
    expect((await call(agentToken, 'GET', '/commands?wait=0')).statusCode).toBe(401);
  });

  it('refuses an unknown or missing token with 401', async () => {
    const res = await call('gxr_nope', 'POST', '/hello', { generation: 1 });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('invalid_run_token');
    expect(
      (await call(null, 'POST', '/hello', { generation: 1 })).statusCode,
    ).toBe(401);
    expect(
      (await call('gx_someapikey', 'GET', '/commands?wait=0')).statusCode,
    ).toBe(401);
  });
});

describe('POST /runner/v1/events', () => {
  it('applies a batch once per seq', async () => {
    const { run, sandbox, token } = await booted();
    await call(token, 'POST', '/hello', { generation: 1 });
    const statusEvents = async () =>
      (
        await deps.db
          .select()
          .from(runEvents)
          .where(eq(runEvents.runId, run.id))
      ).filter((e) => e.type === 'run.status');
    const before = (await statusEvents()).length;

    const batch = { seq: 1, events: [{ type: 'phase', phase: 'planning' }] };
    expect((await call(token, 'POST', '/events', batch)).json()).toEqual({
      ok: true,
    });
    expect((await call(token, 'POST', '/events', batch)).json()).toEqual({
      ok: true,
    });
    expect((await runOf(run.id)).status).toBe('planning');
    expect((await statusEvents()).length).toBe(before + 1);
    expect((await sandboxOf(sandbox.id)).lastEventSeq).toBe(1);

    // A heartbeat (empty batch) still counts as a report.
    deps.clock.advance(5000);
    expect(
      (await call(token, 'POST', '/events', { seq: 2, events: [] })).statusCode,
    ).toBe(200);
    const s = await sandboxOf(sandbox.id);
    expect(s.lastEventSeq).toBe(2);
    expect(s.lastSeenAt).toEqual(deps.clock.now());
  });

  it('skips events without a handler and rejects malformed batches', async () => {
    const { token, sandbox } = await booted();
    expect(
      (
        await call(token, 'POST', '/events', {
          seq: 1,
          events: [{ type: 'idle' }],
        })
      ).statusCode,
    ).toBe(200);
    expect((await sandboxOf(sandbox.id)).lastEventSeq).toBe(1);
    expect(
      (
        await call(token, 'POST', '/events', {
          seq: 2,
          events: [{ type: 'nope' }],
        })
      ).statusCode,
    ).toBe(200); // an event that doesn't parse is skipped and alerted, not refused (R10)
    expect(
      (await call(token, 'POST', '/events', { seq: 'x', events: [] }))
        .statusCode,
    ).toBe(400);
    expect(
      (await call(token, 'POST', '/events', { seq: 0, events: [] })).statusCode,
    ).toBe(400);
  });

  it('skips an event whose handler throws and applies the rest of the batch', async () => {
    const { run, sandbox, token } = await booted();
    await call(token, 'POST', '/hello', { generation: 1 });
    const original = EVENT_HANDLERS.idle;
    EVENT_HANDLERS.idle = async () => {
      throw new Error('boom');
    };
    try {
      const batch = {
        seq: 1,
        events: [{ type: 'phase', phase: 'planning' }, { type: 'idle' }],
      };
      expect((await call(token, 'POST', '/events', batch)).statusCode).toBe(
        200,
      );
      expect((await runOf(run.id)).status).toBe('planning');
      expect((await sandboxOf(sandbox.id)).lastEventSeq).toBe(1);
    } finally {
      EVENT_HANDLERS.idle = original;
    }
  });

  it('refuses the whole batch on a temporary database error, keeps none of it, and applies it when sent again', async () => {
    const { run, sandbox, token } = await booted();
    await call(token, 'POST', '/hello', { generation: 1 });
    const original = EVENT_HANDLERS.idle;
    // What drizzle throws for a deadlock: its own error, with the driver's as the cause.
    EVENT_HANDLERS.idle = async () => {
      throw new Error('Failed query: select graphile_worker.add_job(...)', {
        cause: Object.assign(new Error('deadlock detected'), { code: '40P01' }),
      });
    };
    const batch = {
      seq: 1,
      events: [{ type: 'phase', phase: 'planning' }, { type: 'idle' }],
    };
    try {
      expect((await call(token, 'POST', '/events', batch)).statusCode).toBe(
        500,
      );
      // Nothing of the batch is kept, not even the event before the failing one.
      expect((await runOf(run.id)).status).not.toBe('planning');
      expect((await sandboxOf(sandbox.id)).lastEventSeq).toBe(0);
    } finally {
      EVENT_HANDLERS.idle = original;
    }
    // The runner sends the same batch again: it applies.
    expect((await call(token, 'POST', '/events', batch)).statusCode).toBe(200);
    expect((await runOf(run.id)).status).toBe('planning');
    expect((await sandboxOf(sandbox.id)).lastEventSeq).toBe(1);
  });

  it('a skipped event’s alert names the Postgres error behind it', async () => {
    const { token } = await booted();
    await call(token, 'POST', '/hello', { generation: 1 });
    const original = EVENT_HANDLERS.idle;
    EVENT_HANDLERS.idle = async () => {
      throw new Error('Failed query: insert into "slice_repos" ...', {
        cause: Object.assign(
          new Error('duplicate key value violates unique constraint "x"'),
          {
            code: '23505',
            detail: 'Key (id)=(1) already exists.',
          },
        ),
      });
    };
    const spy = vi.spyOn(deps.logger, 'error');
    try {
      const res = await call(token, 'POST', '/events', {
        seq: 1,
        events: [{ type: 'idle' }],
      });
      expect(res.statusCode).toBe(200);
      const [alert] = spy.mock.calls
        .map(([o]) => o as { event?: string; cause?: string })
        .filter((o) => o.event === 'ops_alert');
      expect(alert!.cause).toBe(
        'Skipped a idle event: Failed query: insert into "slice_repos" ... [postgres 23505: duplicate key value violates unique constraint "x" (Key (id)=(1) already exists.)]',
      );
    } finally {
      spy.mockRestore();
      EVENT_HANDLERS.idle = original;
    }
  });

  it('applies the other events of a batch with one invalid event and logs one bad_event ops_alert', async () => {
    const { run, sandbox, token } = await booted();
    await call(token, 'POST', '/hello', { generation: 1 });
    const spy = vi.spyOn(deps.logger, 'error');
    try {
      const batch = {
        seq: 1,
        events: [
          { type: 'phase', phase: 'planning' },
          { type: 'progress', message: 'x'.repeat(400) },
          { type: 'progress', message: 'fine' },
        ],
      };
      expect((await call(token, 'POST', '/events', batch)).statusCode).toBe(
        200,
      );
      expect((await runOf(run.id)).status).toBe('planning');
      expect((await sandboxOf(sandbox.id)).lastEventSeq).toBe(1);
      const alerts = spy.mock.calls.filter(
        ([o]) => (o as { event?: string }).event === 'ops_alert',
      );
      expect(alerts).toHaveLength(1);
      expect((alerts[0]![0] as { check: string }).check).toBe('bad_event');
    } finally {
      spy.mockRestore();
    }
  });

  it('recovers on an ours error, ends the run on a user error', async () => {
    const a = await booted();
    await call(a.token, 'POST', '/events', {
      seq: 1,
      events: [
        { type: 'error', kind: 'ours', step: 'clone', cause: 'disk full' },
      ],
    });
    expect((await runOf(a.run.id)).status).toBe('recovering');
    const b = await booted();
    await call(b.token, 'POST', '/events', {
      seq: 1,
      events: [
        {
          type: 'error',
          kind: 'user',
          step: 'setup',
          cause: 'pnpm install failed',
        },
      ],
    });
    expect(await runOf(b.run.id)).toMatchObject({
      status: 'failed',
      endReason: 'setup_failed',
      endDetail: expect.stringContaining('pnpm install failed'),
    });
  });
});

describe('commands', () => {
  it('returns a command made by sendCommand at once, and not again once acked', async () => {
    const { run, token } = await booted();
    const id = await withTx(deps.db, (tx) =>
      sendCommand(tx, run.id, 'hard_stop', { reason: 'compute limit' }),
    );
    const res = await call(token, 'GET', '/commands?wait=30');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      commands: [
        { id, type: 'hard_stop', payload: { reason: 'compute limit' } },
      ],
      ...NO_AI_LIMIT,
    });

    expect((await call(token, 'POST', `/commands/${id}/ack`)).json()).toEqual({
      ok: true,
    });
    const [row] = await deps.db
      .select()
      .from(runnerCommands)
      .where(eq(runnerCommands.id, id));
    expect(row!.ackedAt).toEqual(TEST_START_TIME);
    // Idempotent.
    expect((await call(token, 'POST', `/commands/${id}/ack`)).statusCode).toBe(
      200,
    );
    expect((await call(token, 'GET', '/commands?wait=0')).json()).toEqual({
      commands: [],
      ...NO_AI_LIMIT,
    });
    expect(
      (await call(token, 'POST', `/commands/not-a-uuid/ack`)).statusCode,
    ).toBe(404);
  });

  it('wakes a waiting poll within a second of the NOTIFY', async () => {
    const { run, token } = await booted();
    const other = await booted();
    const poll = call(token, 'GET', '/commands?wait=10');
    await new Promise((r) => setTimeout(r, 300));
    // A command for another run doesn't answer this poll.
    await withTx(deps.db, (tx) => sendCommand(tx, other.run.id, 'cancel', {}));
    await new Promise((r) => setTimeout(r, 200));
    const id = await withTx(deps.db, (tx) =>
      sendCommand(tx, run.id, 'cancel', {}),
    );
    const res = await poll;
    expect(res.json()).toEqual({
      commands: [{ id, type: 'cancel', payload: {} }],
      ...NO_AI_LIMIT,
    });
  });

  it('answers an empty list after the wait', async () => {
    const { token } = await booted();
    const t0 = Date.now();
    expect((await call(token, 'GET', '/commands?wait=1')).json()).toEqual({
      commands: [],
      ...NO_AI_LIMIT,
    });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  });

  it('never stores sign_in_code', async () => {
    const { run } = await booted();
    await expect(
      withTx(deps.db, (tx) =>
        sendCommand(
          tx,
          run.id,
          'sign_in_code' as never,
          { code: 'x' } as never,
        ),
      ),
    ).rejects.toThrow(/never stored/);
  });
});

describe('POST /runner/v1/uploads', () => {
  it('returns a presigned URL whose PUT stores the object', async () => {
    const { run, runRepo, token } = await booted();
    const res = await call(token, 'POST', '/uploads', {
      kind: 'bundle',
      runRepoId: runRepo.id,
    });
    expect(res.statusCode).toBe(200);
    const { url, key } = res.json();
    expect(key).toBe(`runs/${run.id}/bundles/${runRepo.id}.bundle`);
    const u = new URL(url);
    const put = await app.inject({
      method: 'PUT',
      url: u.pathname + u.search,
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('bundle bytes'),
    });
    expect(put.statusCode).toBe(204);
    expect((await deps.store.get(key))?.toString()).toBe('bundle bytes');

    expect(
      (await call(token, 'POST', '/uploads', { kind: 'checkpoint' })).json()
        .key,
    ).toBe(`runs/${run.id}/checkpoint.tar.gz`);
    expect(
      (
        await call(token, 'POST', '/uploads', {
          kind: 'transcript',
          engineTaskId: 't3',
        })
      ).json().key,
    ).toBe(`runs/${run.id}/transcripts/t3.jsonl`);
  });

  it("refuses another run's repo and a bad task id", async () => {
    const a = await booted();
    const b = await booted();
    expect(
      (
        await call(a.token, 'POST', '/uploads', {
          kind: 'bundle',
          runRepoId: b.runRepo.id,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await call(a.token, 'POST', '/uploads', {
          kind: 'transcript',
          engineTaskId: '../x',
        })
      ).statusCode,
    ).toBe(400);
  });
});

describe('phase events', () => {
  it('skip a move the state machine refuses', async () => {
    const { run, token } = await booted();
    await call(token, 'POST', '/hello', { generation: 1 });
    await withTx(deps.db, (tx) => moveRun(tx, run.id, 'planning'));
    const res = await call(token, 'POST', '/events', {
      seq: 1,
      events: [{ type: 'phase', phase: 'setting_up' }],
    });
    expect(res.statusCode).toBe(200);
    expect((await runOf(run.id)).status).toBe('planning');
  });
});
