import { runs, sandboxes, slices, users, withTx } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  runJobsUntilIdle,
  signUpAndLogIn,
  type TestDeps,
} from '../test/helpers.js';
import { seedRun, seedSandbox } from '../test/runs.js';
import { buildApp } from './app.js';
import { createCrypto } from './lib/crypto.js';
import { AppError } from './lib/errors.js';
import { listen, pgNotify } from './lib/notify-pg.js';
import { parse } from './lib/validate.js';
import { handlers } from './worker/task-list.js';
import { z } from 'zod';

let deps: TestDeps;
let app: FastifyInstance;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  app.get('/test/conflict', async () => {
    throw new AppError(409, 'x', 'y');
  });
  app.get('/test/boom', async () => {
    throw new Error('secret internals');
  });
  app.post('/test/validate', async (req) =>
    parse(z.object({ name: z.string() }), req.body),
  );
  app.get(
    '/test/limited',
    { config: { rateLimit: { max: 2, timeWindow: '1 minute' } } },
    async () => ({ ok: true }),
  );
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await deps?.close();
});

const jobCount = async () => {
  const { rows } = await deps.pool.query<{ n: string }>(
    'select count(*) as n from graphile_worker.jobs',
  );
  return Number(rows[0]!.n);
};

describe('app', () => {
  it('GET /health answers ok with the role', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, role: 'all' });
  });

  it('allows APP_URL with credentials on /api/*, and answers preflights', async () => {
    const origin = new URL(deps.config.APP_URL).origin;
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { origin },
    });
    expect(res.headers['access-control-allow-origin']).toBe(origin);
    expect(res.headers['access-control-allow-credentials']).toBe('true');

    const pre = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/runs',
      headers: { origin, 'access-control-request-method': 'PATCH' },
    });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe(origin);
    expect(String(pre.headers['access-control-allow-methods'])).toContain(
      'PATCH',
    );
  });

  it('refuses other origins, and sends no CORS headers outside /api/*', async () => {
    const other = await app.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { origin: 'https://evil.example' },
    });
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
    const health = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: new URL(deps.config.APP_URL).origin },
    });
    expect(health.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows CORS_ORIGINS too', async () => {
    const extra = await buildApp({
      ...deps,
      config: {
        ...deps.config,
        CORS_ORIGINS: 'https://staging.gx.example, https://b.example/',
      },
    });
    try {
      for (const origin of [
        'https://staging.gx.example',
        'https://b.example',
      ]) {
        const res = await extra.inject({
          method: 'GET',
          url: '/api/v1/me',
          headers: { origin },
        });
        expect(res.headers['access-control-allow-origin']).toBe(origin);
      }
    } finally {
      await extra.close();
    }
  });

  it('an unknown route is a 404 with an error body', async () => {
    const res = await app.inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: 'not_found' } });
  });

  it('an AppError becomes its status and body', async () => {
    const res = await app.inject({ method: 'GET', url: '/test/conflict' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'x', message: 'y' } });
  });

  it('an unknown error is a 500 that hides its message', async () => {
    const res = await app.inject({ method: 'GET', url: '/test/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: {
        code: 'internal_error',
        message: 'Something went wrong on our side. Try again.',
      },
    });
  });

  it('validation failures are 400 invalid_request with the issues', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/test/validate',
      payload: { name: 3 },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.code).toBe('invalid_request');
    expect(body.error.details.issues[0].path).toEqual(['name']);
  });

  it('malformed JSON is 400 invalid_request', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/test/validate',
      headers: { 'content-type': 'application/json' },
      payload: '{bad',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_request');
  });

  it('refuses a NUL character in a body or a path with 400, not 500', async () => {
    const body = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'a\0@example.com', password: 'correct horse battery' },
    });
    expect(body.statusCode).toBe(400);
    expect(body.json().error).toEqual({
      code: 'invalid_request',
      message:
        'email contains a NUL character (\\u0000). Remove it and try again.',
    });
    const { cookie } = await signUpAndLogIn(app, deps);
    const path = await app.inject({
      method: 'GET',
      url: '/api/v1/repos/by-name/acme/%00',
      headers: { cookie },
    });
    expect(path.statusCode).toBe(400);
    expect(path.json().error.code).toBe('invalid_request');
  });

  it('rate-limited routes answer 429 rate_limited', async () => {
    for (let i = 0; i < 2; i++)
      expect((await app.inject({ url: '/test/limited' })).statusCode).toBe(200);
    const res = await app.inject({ url: '/test/limited' });
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({
      error: {
        code: 'rate_limited',
        message: 'Too many attempts. Try again in 1 minute.',
      },
    });
  });
});

describe('crypto', () => {
  it('round-trips, and a different key version fails', () => {
    const { ciphertext, keyVersion } = deps.crypto.encrypt('sk-ant-secret');
    expect(keyVersion).toBe(1);
    expect(ciphertext.includes(Buffer.from('sk-ant-secret'))).toBe(false);
    expect(deps.crypto.decrypt(ciphertext, keyVersion)).toBe('sk-ant-secret');

    const rotated = createCrypto({
      MASTER_KEYS: new Map([
        [1, deps.config.MASTER_KEYS.get(1)!],
        [2, Buffer.alloc(32, 9)],
      ]),
      MASTER_KEY_VERSION: 2,
    });
    expect(() => rotated.decrypt(ciphertext, 2)).toThrow();
    expect(rotated.decrypt(ciphertext, 1)).toBe('sk-ant-secret');
    expect(() => deps.crypto.decrypt(ciphertext, 3)).toThrow();
  });
});

describe('jobs', () => {
  it('a job added in a rolled-back transaction is gone; a committed one stays', async () => {
    const before = await jobCount();
    await expect(
      withTx(deps.db, async (tx) => {
        await deps.jobs.add(tx, 'send_email', { to: 'a@example.com' });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await jobCount()).toBe(before);

    await withTx(deps.db, async (tx) => {
      await deps.jobs.add(
        tx,
        'send_email',
        { to: 'a@example.com' },
        { jobKey: 'k1' },
      );
    });
    expect(await jobCount()).toBe(before + 1);
  });

  it('runJobsUntilIdle runs ready jobs, but not future ones', async () => {
    const seen: unknown[] = [];
    handlers.purge_old_data = async (payload) => {
      seen.push(payload);
    };
    try {
      await deps.jobs.add(deps.db, 'purge_old_data', { n: 1 });
      await deps.jobs.add(
        deps.db,
        'purge_old_data',
        { n: 2 },
        { runAt: new Date(Date.now() + 3_600_000) },
      );
      await runJobsUntilIdle(deps);
      expect(seen).toEqual([{ n: 1 }]);
    } finally {
      delete handlers.purge_old_data;
    }
  });
});

describe('object store', () => {
  it('a presigned PUT then GET works through the app; a tampered signature is 403', async () => {
    const key = 'runs/abc/transcripts/t1.jsonl';
    const put = new URL(await deps.store.presignPut(key, 300));
    expect(put.origin).toBe('http://api.test');
    const putRes = await app.inject({
      method: 'PUT',
      url: put.pathname + put.search,
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('hello world'),
    });
    expect(putRes.statusCode).toBe(204);
    expect((await deps.store.get(key))?.toString()).toBe('hello world');

    const get = new URL(await deps.store.presignGet(key, 300));
    const getRes = await app.inject({
      method: 'GET',
      url: get.pathname + get.search,
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.body).toBe('hello world');

    const tampered = get.search.replace(
      /sig=([0-9a-f])/,
      (_m, c: string) => `sig=${c === '0' ? '1' : '0'}`,
    );
    const bad = await app.inject({
      method: 'GET',
      url: get.pathname + tampered,
    });
    expect(bad.statusCode).toBe(403);
    expect(bad.json().error.code).toBe('bad_signature');

    // A GET signature can't be used to PUT.
    const wrongMethod = await app.inject({
      method: 'PUT',
      url: get.pathname + get.search,
      payload: 'x',
      headers: { 'content-type': 'text/plain' },
    });
    expect(wrongMethod.statusCode).toBe(403);

    // Expired links are refused.
    deps.clock.advance(301_000);
    expect(
      (await app.inject({ method: 'GET', url: get.pathname + get.search }))
        .statusCode,
    ).toBe(403);
    deps.clock.advance(-301_000);

    const missing = new URL(
      await deps.store.presignGet('runs/abc/missing', 300),
    );
    expect(
      (
        await app.inject({
          method: 'GET',
          url: missing.pathname + missing.search,
        })
      ).statusCode,
    ).toBe(404);

    await deps.store.deletePrefix('runs/abc/');
    expect(await deps.store.get(key)).toBeNull();
  });
});

describe('storage ranges', () => {
  it('serves an MP4 as video/mp4 with byte ranges, as a video player asks', async () => {
    const key = 'runs/abc/demo/video-0.mp4';
    await deps.store.put(key, Buffer.from('0123456789'));
    const get = new URL(
      await deps.store.presignGet(key, 300, { browser: true }),
    );
    const url = get.pathname + get.search;

    const whole = await app.inject({ method: 'GET', url });
    expect(whole.statusCode).toBe(200);
    expect(whole.headers['content-type']).toBe('video/mp4');
    expect(whole.headers['accept-ranges']).toBe('bytes');

    const part = await app.inject({
      method: 'GET',
      url,
      headers: { range: 'bytes=2-5' },
    });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe('bytes 2-5/10');
    expect(part.body).toBe('2345');

    const open = await app.inject({
      method: 'GET',
      url,
      headers: { range: 'bytes=7-' },
    });
    expect(open.body).toBe('789');
    const tail = await app.inject({
      method: 'GET',
      url,
      headers: { range: 'bytes=-3' },
    });
    expect(tail.body).toBe('789');

    const past = await app.inject({
      method: 'GET',
      url,
      headers: { range: 'bytes=10-' },
    });
    expect(past.statusCode).toBe(416);
    expect(past.headers['content-range']).toBe('bytes */10');
    await deps.store.deletePrefix('runs/abc/');
  });
});

describe('database', () => {
  it('allows several active runs per user (the plan limits them, PRD 7.1)', async () => {
    const [user] = await deps.db
      .insert(users)
      .values({ email: 'One@Example.com', passwordHash: 'x' })
      .returning();
    const run = {
      userId: user!.id,
      title: 'R',
      prdText: '# R',
      accessMode: 'api_key' as const,
      autonomy: 'ask' as const,
      taskApproval: false,
      strongModel: user!.claudeStrongModel,
      lightModel: user!.claudeLightModel,
      limits: {},
    };
    const [first] = await deps.db.insert(runs).values(run).returning();
    expect(first!.status).toBe('starting');
    await deps.db.insert(runs).values(run);
  });

  it('emails are case-insensitive and defaults apply', async () => {
    const [u] = await deps.db
      .insert(users)
      .values({ email: 'case@example.com', passwordHash: 'x' })
      .returning();
    expect(u).toMatchObject({
      claudeStrongModel: 'claude-opus-5-5',
      claudeLightModel: 'claude-sonnet-5-5',
      defaultProvider: 'claude',
      defaultAutonomy: 'ask',
      plan: 'free',
    });
    await expect(
      deps.db
        .insert(users)
        .values({ email: 'CASE@example.com', passwordHash: 'x' }),
    ).rejects.toThrow();
  });
});

describe('LISTEN/NOTIFY', () => {
  it('delivers notifications sent inside a committed transaction', async () => {
    const got: unknown[] = [];
    const unlisten = await listen(deps.pool, 'run_events', (p) => got.push(p));
    try {
      await withTx(deps.db, async (tx) =>
        pgNotify(tx, 'run_events', { runId: 'r1', eventId: 1 }),
      );
      await vi.waitFor(() =>
        expect(got).toEqual([{ runId: 'r1', eventId: 1 }]),
      );
    } finally {
      await unlisten();
    }
  });
});

describe('dev routes', () => {
  it('are absent outside development (production config)', async () => {
    expect(deps.config.NODE_ENV).not.toBe('development');
    const res = await app.inject({
      method: 'POST',
      url: '/_gx/clock/advance',
      payload: { ms: 1000 },
    });
    expect(res.statusCode).toBe(404);
  });

  it('advance the clock in development', async () => {
    const { OffsetClock } = await import('./lib/clock.js');
    const dev = await createTestDeps({
      config: { NODE_ENV: 'development' },
      clock: new OffsetClock(),
    });
    const devApp = await buildApp(dev);
    try {
      const before = dev.clock.now().getTime();
      const res = await devApp.inject({
        method: 'POST',
        url: '/_gx/clock/advance',
        payload: { ms: 3_600_000 },
      });
      expect(res.statusCode).toBe(200);
      expect(dev.clock.now().getTime() - before).toBeGreaterThanOrEqual(
        3_600_000,
      );
    } finally {
      await devApp.close();
      await dev.close();
    }
  });
  it('read the clock, which starts where OffsetClock was told to', async () => {
    const { OffsetClock } = await import('./lib/clock.js');
    const start = new Date('2027-01-02T03:04:05.000Z');
    const dev = await createTestDeps({
      config: { NODE_ENV: 'development' },
      clock: new OffsetClock(start),
    });
    const devApp = await buildApp(dev);
    try {
      const res = await devApp.inject({ method: 'GET', url: '/_gx/clock' });
      expect(res.statusCode).toBe(200);
      const now = new Date(res.json<{ now: string }>().now).getTime();
      expect(now).toBeGreaterThanOrEqual(start.getTime());
      expect(now - start.getTime()).toBeLessThan(60_000);
    } finally {
      await devApp.close();
      await dev.close();
    }
  });

  it('put an account on a plan', async () => {
    const dev = await createTestDeps({ config: { NODE_ENV: 'development' } });
    const devApp = await buildApp(dev);
    try {
      const { user } = await seedRun(dev, {});
      const post = (payload: { email: string; plan: string }) =>
        devApp.inject({ method: 'POST', url: '/_gx/plan', payload });
      const res = await post({ email: user.email, plan: 'internal' });
      expect(res.statusCode, res.body).toBe(200);
      const [row] = await dev.db.select().from(users).where(eq(users.id, user.id));
      expect(row!.plan).toBe('internal');
      expect((await post({ email: 'nobody@example.com', plan: 'free' })).statusCode).toBe(404);
      expect((await post({ email: user.email, plan: 'gold' })).statusCode).toBe(400);
      expect((await post({ email: user.email, plan: 'pro' })).statusCode).toBe(400);
    } finally {
      await devApp.close();
      await dev.close();
    }
  });

  it('run one watchdog round now: a GitHub hold past its end ends the run', async () => {
    const dev = await createTestDeps({ config: { NODE_ENV: 'development' } });
    const devApp = await buildApp(dev);
    try {
      const { run } = await seedRun(dev, { status: 'waiting_for_github' });
      await dev.db
        .update(runs)
        .set({
          githubBlockedAt: new Date(dev.clock.now().getTime() - 8 * 86_400_000),
          githubHoldUntil: new Date(dev.clock.now().getTime() - 60_000),
          githubHoldReason: 'github_revoked',
        })
        .where(eq(runs.id, run.id));
      const res = await devApp.inject({ method: 'POST', url: '/_gx/watchdog' });
      expect(res.statusCode, res.body).toBe(200);
      const [row] = await dev.db.select().from(runs).where(eq(runs.id, run.id));
      expect(row).toMatchObject({ status: 'partial', endReason: 'github_revoked' });
    } finally {
      await devApp.close();
      await dev.close();
    }
  });

  it('run the watchdog once: a main sandbox whose runner exited is lost and the run recovers', async () => {
    const dev = await createTestDeps({ config: { NODE_ENV: 'development' } });
    const devApp = await buildApp(dev);
    try {
      const seeded = await seedRun(dev, { status: 'running' });
      const { sandbox } = await seedSandbox(dev, seeded.run.id, { status: 'running' });
      // It said hello two minutes ago, then its process exited.
      await dev.db
        .update(sandboxes)
        .set({ lastSeenAt: new Date(dev.clock.now().getTime() - 2 * 60_000) })
        .where(eq(sandboxes.id, sandbox.id));
      dev.fakes.sandboxes.sandboxes.set(sandbox.providerSandboxId!, {
        providerId: sandbox.providerSandboxId!,
        spec: { runId: seeded.run.id, generation: 1, env: {}, allowOut: [] } as never,
        state: 'stopped',
      });

      const res = await devApp.inject({ method: 'POST', url: '/_gx/watchdog' });
      expect(res.statusCode, res.body).toBe(200);
      const [row] = await dev.db.select().from(sandboxes).where(eq(sandboxes.id, sandbox.id));
      expect(row!.status).toBe('lost');
      const [run] = await dev.db.select().from(runs).where(eq(runs.id, seeded.run.id));
      expect(run!.status).toBe('recovering');
    } finally {
      await devApp.close();
      await dev.close();
    }
  });

  it('kill or hang the newest live sandbox of a job, recording nothing', async () => {
    const dev = await createTestDeps({ config: { NODE_ENV: 'development' } });
    const devApp = await buildApp(dev);
    try {
      const seeded = await seedRun(dev, { status: 'running' });
      const [slice] = await dev.db
        .insert(slices)
        .values({ runId: seeded.run.id, seq: 2, title: 'Two', summary: 'Two works.' })
        .returning();
      const old = await seedSandbox(dev, seeded.run.id, {
        job: 'slice',
        sliceId: slice!.id,
        status: 'destroyed',
      });
      const live = await seedSandbox(dev, seeded.run.id, {
        job: 'slice',
        sliceId: slice!.id,
        generation: 2,
        status: 'running',
      });
      const main = await seedSandbox(dev, seeded.run.id, { status: 'running' });
      for (const { sandbox } of [old, live, main])
        dev.fakes.sandboxes.sandboxes.set(sandbox.providerSandboxId!, {
          providerId: sandbox.providerSandboxId!,
          spec: { runId: seeded.run.id, generation: sandbox.generation, env: {}, allowOut: [] } as never,
          state: 'running',
        });
      const post = (url: string, payload: Record<string, unknown>) =>
        devApp.inject({ method: 'POST', url, payload });
      const runId = `run_${seeded.run.id}`;

      const hang = await post('/_gx/hang-sandbox', { runId, job: 'slice', sliceSeq: 2 });
      expect(hang.statusCode, hang.body).toBe(200);
      expect(hang.json()).toMatchObject({ providerSandboxId: live.sandbox.providerSandboxId });
      expect(dev.fakes.sandboxes.sandboxes.get(live.sandbox.providerSandboxId!)!.state).toBe('running');

      const kill = await post('/_gx/kill-sandbox', { runId, job: 'slice', sliceSeq: 2 });
      expect(kill.statusCode, kill.body).toBe(200);
      expect(dev.fakes.sandboxes.sandboxes.get(live.sandbox.providerSandboxId!)!.state).toBe('stopped');
      // The main sandbox and the old slice sandbox are untouched, and no row changed.
      expect(dev.fakes.sandboxes.sandboxes.get(main.sandbox.providerSandboxId!)!.state).toBe('running');
      expect(dev.fakes.sandboxes.sandboxes.get(old.sandbox.providerSandboxId!)!.state).toBe('running');
      const rows = await dev.db.select().from(sandboxes).where(eq(sandboxes.runId, seeded.run.id));
      expect(rows.find((r) => r.id === live.sandbox.id)!.status).toBe('running');

      // Killing it again: its runner already exited.
      expect((await post('/_gx/kill-sandbox', { runId, job: 'slice', sliceSeq: 2 })).statusCode).toBe(409);
      expect((await post('/_gx/kill-sandbox', { runId, job: 'demo' })).statusCode).toBe(404);
      expect((await post('/_gx/kill-sandbox', { runId, job: 'slice', sliceSeq: 9 })).statusCode).toBe(404);
      expect((await post('/_gx/kill-sandbox', { runId, job: 'main' })).statusCode).toBe(200);
    } finally {
      await devApp.close();
      await dev.close();
    }
  });
});
