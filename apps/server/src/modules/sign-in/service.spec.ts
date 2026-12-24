import { Writable } from 'node:stream';
import { runs } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { eq, sql } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { pino } from 'pino';
import {
  createTestDeps,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import { createDeps, type Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { LOG_REDACT_PATHS } from '../../lib/logger.js';
import { submitSignInCode } from './service.js';

/**
 * Two API instances on one database: the MCP call reaches instance A, the runner's long
 * poll is held by instance B. `NOTIFY` wakes B, which reads the code from `sign_in_codes`
 * (encrypted); once the runner acks it, the code is in no table and no log line.
 */

const lines: string[] = [];
function capturingLogger(): FastifyBaseLogger {
  const sink = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  return pino(
    {
      level: 'debug',
      redact: { paths: LOG_REDACT_PATHS, censor: '[redacted]' },
    },
    sink,
  ) as unknown as FastifyBaseLogger;
}

let deps: TestDeps;
let depsB: Deps;
let appA: FastifyInstance;
let appB: FastifyInstance;

beforeAll(async () => {
  deps = await createTestDeps({ logger: capturingLogger() });
  depsB = await createDeps(deps.config, {
    db: deps.db,
    pool: deps.pool,
    clock: deps.clock,
    email: deps.email,
    push: deps.push,
    slack: deps.slack,
    sandboxes: deps.sandboxes,
    store: deps.store,
    logger: capturingLogger(),
  });
  appA = await buildApp(deps);
  appB = await buildApp(depsB);
  await Promise.all([appA.ready(), appB.ready()]);
  await Promise.all([deps.signInRelay.ready(), depsB.signInRelay.ready()]);
});
afterAll(async () => {
  await appA?.close();
  await appB?.close();
  await depsB?.listener.close();
  await deps?.close();
});
beforeEach(() => deps.clock.set(TEST_START_TIME));

const LINK = 'https://claude.ai/oauth/authorize?fake=1';

async function signingIn(provider: 'claude' | 'codex' = 'claude') {
  const seeded = await seedRun(deps, {
    accessMode: 'subscription',
    status: 'signing_in',
    provider,
  });
  await deps.db
    .update(runs)
    .set({ signInUrl: LINK })
    .where(eq(runs.id, seeded.run.id));
  const { token } = await seedSandbox(deps, seeded.run.id, {
    status: 'running',
  });
  return { ...seeded, token, apiId: toApiId('run', seeded.run.id) };
}

/** The runner's long poll, held by instance B. */
function pollOnB(token: string) {
  return appB.inject({
    method: 'GET',
    url: '/runner/v1/commands?wait=10',
    headers: { authorization: `Bearer ${token}` },
  });
}

function ack(app: FastifyInstance, token: string, id: string, body: unknown) {
  return app.inject({
    method: 'POST',
    url: `/runner/v1/commands/${encodeURIComponent(id)}/ack`,
    headers: { authorization: `Bearer ${token}` },
    payload: body as Record<string, unknown>,
  });
}

/** Waits until instance B's poll is subscribed for the run. */
async function settle() {
  await new Promise((r) => setTimeout(r, 150));
}

async function errorOf(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof AppError) return e;
    throw e;
  }
  throw new Error('expected an AppError');
}

/** Every row of every table, as text. */
async function everyRow(): Promise<string> {
  const tables = await deps.db.execute<{ s: string; t: string }>(
    sql`select table_schema as s, table_name as t from information_schema.tables
        where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`,
  );
  let all = '';
  for (const { s, t } of tables.rows) {
    const rows = await deps.db.execute<{ r: string }>(
      sql.raw(`select x::text as r from "${s}"."${t}" x`),
    );
    all += rows.rows.map((r) => r.r).join('\n');
  }
  return all;
}

describe('submitSignInCode', () => {
  it('delivers the code through the other instance’s long poll and returns once the runner accepted it', async () => {
    const r = await signingIn();
    const code = 'code-delivered-AbC123#state';
    const poll = pollOnB(r.token);
    await settle();
    const submitted = submitSignInCode(deps, r.user.id, r.apiId, code);

    const res = await poll;
    expect(res.statusCode, res.body).toBe(200);
    const [cmd] = res.json().commands;
    expect(cmd).toMatchObject({ type: 'sign_in_code', payload: { code } });
    expect(cmd.id).toMatch(/^signin:[0-9a-f-]{36}$/);

    const acked = await ack(appB, r.token, cmd.id, { ok: true });
    expect(acked.statusCode, acked.body).toBe(200);
    await expect(submitted).resolves.toEqual({
      ok: true,
      message: 'Signed in. The run is starting.',
    });

    // It's in no table and no log line.
    expect(await everyRow()).not.toContain(code);
    expect(lines.join('')).not.toContain(code);
  });

  it('keeps a code that arrives between two polls for the next one', async () => {
    const r = await signingIn();
    const submitted = submitSignInCode(
      deps,
      r.user.id,
      r.apiId,
      'between-polls-code',
    );
    await settle();
    const res = await pollOnB(r.token);
    const [cmd] = res.json().commands;
    expect(cmd.payload.code).toBe('between-polls-code');
    await ack(appA, r.token, cmd.id, { ok: true });
    await expect(submitted).resolves.toMatchObject({ ok: true });
  });

  it('answers sign_in_not_delivered when no runner takes the code', async () => {
    const r = await signingIn();
    const e = await errorOf(
      submitSignInCode(deps, r.user.id, r.apiId, 'nobody-listens', {
        timeoutMs: 300,
      }),
    );
    expect(e).toMatchObject({ status: 503, code: 'sign_in_not_delivered' });
  });

  it('answers sign_in_code_rejected when Claude rejects the code, and hides the spent link', async () => {
    const r = await signingIn();
    const poll = pollOnB(r.token);
    await settle();
    const submitted = submitSignInCode(
      deps,
      r.user.id,
      r.apiId,
      'wrong-code-xyz',
    );
    const [cmd] = (await poll).json().commands;
    await ack(appB, r.token, cmd.id, {
      ok: false,
      message: 'The code is invalid.',
    });
    const e = await errorOf(submitted);
    expect(e).toMatchObject({ status: 422, code: 'sign_in_code_rejected' });
    expect(e.message).toBe(
      'Claude rejected the code. Open the new sign-in link from get_run_status and try again.',
    );
    expect(
      (await deps.db.select().from(runs).where(eq(runs.id, r.run.id)))[0]!
        .signInUrl,
    ).toBeNull();
  });

  it('answers run_not_signing_in for a run that isn’t signing in, and run_not_found for another user’s', async () => {
    const r = await signingIn();
    await deps.db
      .update(runs)
      .set({ status: 'setting_up' })
      .where(eq(runs.id, r.run.id));
    const e = await errorOf(submitSignInCode(deps, r.user.id, r.apiId, 'x'));
    expect(e).toMatchObject({ status: 409, code: 'run_not_signing_in' });
    expect(e.message).toBe(
      "This run isn't waiting for a sign-in. Check its status with get_run_status.",
    );

    const other = await signingIn();
    const n = await errorOf(
      submitSignInCode(deps, r.user.id, other.apiId, 'x'),
    );
    expect(n.code).toBe('run_not_found');
  });

  it('ignores an ack from another run’s runner', async () => {
    const r = await signingIn();
    const other = await signingIn();
    const poll = pollOnB(r.token);
    await settle();
    const submitted = submitSignInCode(deps, r.user.id, r.apiId, 'mine-only', {
      timeoutMs: 1500,
    });
    const [cmd] = (await poll).json().commands;
    await ack(appB, other.token, cmd.id, { ok: true });
    const e = await errorOf(submitted);
    expect(e.code).toBe('sign_in_not_delivered');
  });

  it('redacts a sign-in code from logged MCP arguments and command payloads', () => {
    const before = lines.length;
    deps.logger.info(
      {
        req: {
          body: {
            params: { arguments: { runId: 'run_x', code: 'logged-code-1' } },
          },
        },
      },
      'mcp',
    );
    deps.logger.info(
      {
        commands: [
          {
            id: 'signin:x',
            type: 'sign_in_code',
            payload: { code: 'logged-code-2' },
          },
        ],
      },
      'poll',
    );
    deps.logger.info({ args: { code: 'logged-code-3' } }, 'tool');
    const out = lines.slice(before).join('');
    expect(out).not.toMatch(/logged-code-\d/);
    expect(out).toContain('[redacted]');
  });
});

describe('POST /api/v1/runs/:runId/sign-in-code (the dashboard)', () => {
  async function mine(provider: 'claude' | 'codex' = 'claude') {
    const r = await signingIn(provider);
    const { cookie, userId } = await signUpAndLogIn(appA, deps);
    await deps.db.update(runs).set({ userId }).where(eq(runs.id, r.run.id));
    return { ...r, cookie };
  }
  const post = (
    apiId: string,
    cookie: string,
    payload: Record<string, unknown>,
  ) =>
    appA.inject({
      method: 'POST',
      url: `/api/v1/runs/${apiId}/sign-in-code`,
      headers: { cookie },
      payload,
    });

  it('sends the code to the runner and answers once it was accepted, without storing or logging it', async () => {
    const r = await mine();
    const code = 'dashboard-code-Zx9#state';
    const poll = pollOnB(r.token);
    await settle();
    const res = post(r.apiId, r.cookie, { code: `  ${code}  ` });
    const [cmd] = (await poll).json().commands;
    expect(cmd).toMatchObject({ type: 'sign_in_code', payload: { code } });
    await ack(appB, r.token, cmd.id, { ok: true });
    const done = await res;
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toEqual({
      ok: true,
      message: 'Signed in. The run is starting.',
    });
    expect(await everyRow()).not.toContain(code);
    expect(lines.join('')).not.toContain(code);
  });

  it('answers 400 no_code_needed on a Codex run, without sending anything to the runner', async () => {
    const r = await mine('codex');
    const res = await post(r.apiId, r.cookie, { code: 'ABCD-1234' });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error).toMatchObject({
      code: 'no_code_needed',
      message:
        'This run signs in to Codex in the browser: open the link and enter the code shown there. There is nothing to send back.',
    });
  });

  it('answers 422 sign_in_code_rejected when Claude rejects it', async () => {
    const r = await mine();
    const poll = pollOnB(r.token);
    await settle();
    const res = post(r.apiId, r.cookie, { code: 'nope' });
    const [cmd] = (await poll).json().commands;
    await ack(appB, r.token, cmd.id, {
      ok: false,
      message: 'The code is invalid.',
    });
    const done = await res;
    expect(done.statusCode).toBe(422);
    expect(done.json().error.code).toBe('sign_in_code_rejected');
  });

  it('refuses an empty code, a run that isn’t signing in, and a logged-out caller', async () => {
    const r = await mine();
    expect((await post(r.apiId, r.cookie, { code: '   ' })).statusCode).toBe(
      400,
    );
    await deps.db
      .update(runs)
      .set({ status: 'setting_up' })
      .where(eq(runs.id, r.run.id));
    const busy = await post(r.apiId, r.cookie, { code: 'x' });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error.code).toBe('run_not_signing_in');
    const anon = await appA.inject({
      method: 'POST',
      url: `/api/v1/runs/${r.apiId}/sign-in-code`,
      payload: { code: 'x' },
    });
    expect(anon.statusCode).toBe(401);
  });
});
