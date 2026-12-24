import { signInCodes } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import { createDeps, type Deps } from '../../deps.js';
import { handlers } from '../../worker/task-list.js';
import { SIGN_IN_CODE_TTL_MS, storeCode } from './codes.js';

/** `sign_in_codes` (R4.1): a pasted code survives a restart until the runner takes it, or 10 minutes. */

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

async function signingIn() {
  const seeded = await seedRun(deps, {
    accessMode: 'subscription',
    status: 'signing_in',
    provider: 'claude',
  });
  const { token } = await seedSandbox(deps, seeded.run.id, {
    status: 'running',
  });
  return { ...seeded, token, apiId: toApiId('run', seeded.run.id) };
}

const rowsOf = (runId: string) =>
  deps.db.select().from(signInCodes).where(eq(signInCodes.runId, runId));

function poll(a: FastifyInstance, token: string) {
  return a.inject({
    method: 'GET',
    url: '/runner/v1/commands?wait=0',
    headers: { authorization: `Bearer ${token}` },
  });
}

function ack(token: string, id: string, body: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: `/runner/v1/commands/${encodeURIComponent(id)}/ack`,
    headers: { authorization: `Bearer ${token}` },
    payload: body,
  });
}

describe('sign_in_codes', () => {
  it('stores the code encrypted, expiring 10 minutes after it was stored', async () => {
    const r = await signingIn();
    const code = 'stored-code-Qw7#state';
    await storeCode(deps.db, deps, r.run.id, crypto.randomUUID(), code);
    const [row] = await rowsOf(r.run.id);
    expect(row!.ciphertext.toString('utf8')).not.toContain(code);
    expect(row!.ciphertext.toString('hex')).not.toContain(
      Buffer.from(code).toString('hex'),
    );
    expect(deps.crypto.decrypt(row!.ciphertext, row!.keyVersion)).toBe(code);
    expect(row!.createdAt).toEqual(TEST_START_TIME);
    expect(row!.expiresAt.getTime() - row!.createdAt.getTime()).toBe(
      10 * 60_000,
    );
    expect(SIGN_IN_CODE_TTL_MS).toBe(10 * 60_000);
  });

  it('a second paste replaces the first', async () => {
    const r = await signingIn();
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    await storeCode(deps.db, deps, r.run.id, first, 'first-code');
    deps.clock.advance(1000);
    await storeCode(deps.db, deps, r.run.id, second, 'second-code');
    const rows = await rowsOf(r.run.id);
    expect(rows.map((x) => x.id)).toEqual([second]);
    const res = await poll(app, r.token);
    expect(res.json().commands).toEqual([
      {
        id: `signin:${second}`,
        type: 'sign_in_code',
        payload: { code: 'second-code' },
      },
    ]);
  });

  it('survives a restart: a new instance with an empty relay hands the code to the runner', async () => {
    const r = await signingIn();
    const deliveryId = crypto.randomUUID();
    await storeCode(deps.db, deps, r.run.id, deliveryId, 'after-restart');

    const restarted: Deps = await createDeps(deps.config, {
      db: deps.db,
      pool: deps.pool,
      clock: deps.clock,
      email: deps.email,
      push: deps.push,
      slack: deps.slack,
      sandboxes: deps.sandboxes,
      store: deps.store,
      logger: deps.logger,
    });
    const appB = await buildApp(restarted);
    try {
      await appB.ready();
      const res = await poll(appB, r.token);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().commands).toEqual([
        {
          id: `signin:${deliveryId}`,
          type: 'sign_in_code',
          payload: { code: 'after-restart' },
        },
      ]);
    } finally {
      await appB.close();
      await restarted.listener.close();
    }
  });

  it('wakes a waiting poll once and delivers the code once', async () => {
    const r = await signingIn();
    await deps.signInRelay.ready();
    const waiting = app.inject({
      method: 'GET',
      url: '/runner/v1/commands?wait=10',
      headers: { authorization: `Bearer ${r.token}` },
    });
    const deliveryId = crypto.randomUUID();
    // Stored and notified as `submitSignInCode` does: before or after the poll subscribed, it gets the code once.
    await storeCode(deps.db, deps, r.run.id, deliveryId, 'woken-code');
    await deps.signInRelay.publish(r.run.id, deliveryId);
    const res = await waiting;
    expect(res.json().commands).toEqual([
      {
        id: `signin:${deliveryId}`,
        type: 'sign_in_code',
        payload: { code: 'woken-code' },
      },
    ]);
  });

  it.each([true, false])(
    'deletes the row when the runner acks with ok: %s',
    async (ok) => {
      const r = await signingIn();
      const deliveryId = crypto.randomUUID();
      await storeCode(deps.db, deps, r.run.id, deliveryId, `ack-${ok}`);
      const res = await ack(r.token, `signin:${deliveryId}`, {
        ok,
        ...(ok ? {} : { message: 'The code is invalid.' }),
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(await rowsOf(r.run.id)).toEqual([]);
      expect((await poll(app, r.token)).json().commands).toEqual([]);
    },
  );

  it('keeps the row when another run’s runner acks it', async () => {
    const r = await signingIn();
    const other = await signingIn();
    const deliveryId = crypto.randomUUID();
    await storeCode(deps.db, deps, r.run.id, deliveryId, 'not-yours');
    await ack(other.token, `signin:${deliveryId}`, { ok: true });
    expect(await rowsOf(r.run.id)).toHaveLength(1);
  });

  it('sign_in_codes_cleanup deletes the code after 10 minutes, and a poll no longer returns it', async () => {
    const r = await signingIn();
    const deliveryId = crypto.randomUUID();
    await storeCode(deps.db, deps, r.run.id, deliveryId, 'expiring-code');

    deps.clock.advance(9 * 60_000);
    await handlers.sign_in_codes_cleanup!({}, deps);
    expect(await rowsOf(r.run.id)).toHaveLength(1);

    deps.clock.advance(60_000);
    await handlers.sign_in_codes_cleanup!({}, deps);
    expect(await rowsOf(r.run.id)).toEqual([]);
    expect((await poll(app, r.token)).json().commands).toEqual([]);
  });

  it('a poll skips an expired code the cleanup hasn’t deleted yet', async () => {
    const r = await signingIn();
    await storeCode(deps.db, deps, r.run.id, crypto.randomUUID(), 'stale');
    deps.clock.advance(10 * 60_000 + 1);
    expect((await poll(app, r.token)).json().commands).toEqual([]);
  });
});
