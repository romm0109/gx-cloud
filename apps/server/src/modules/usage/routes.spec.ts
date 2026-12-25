import {
  githubConnections,
  repos,
  runs,
  usageDays,
  withTx,
} from '@graph-execution-cloud/db';
import { fromApiId, toApiId } from '@graph-execution-cloud/shared';
import { desc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  signUpAndLogIn,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { endRun } from '../runs/service.js';
import type {
  UsageEntriesResponse,
  UsageView,
} from '@graph-execution-cloud/contracts';

let deps: TestDeps;
let app: FastifyInstance;
let n = 17_500;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await deps?.close();
});

beforeEach(() => deps.clock.set(new Date('2026-11-19T12:00:00Z')));

async function setup() {
  const id = ++n;
  const gh = { id, login: `octo-${id}`, token: `gho_usage_${id}_abcdefghij` };
  deps.fakes.github.addUser(gh);
  const api = await deps.fakes.github.addRepo({
    owner: `acme-${id}`,
    name: 'api',
    access: { [gh.login]: 'push' },
  });
  const { cookie, userId } = await signUpAndLogIn(app, deps);
  const { key } = await createApiKey(app, cookie);
  const { ciphertext, keyVersion } = deps.crypto.encrypt(gh.token);
  await deps.db.insert(githubConnections).values({
    userId,
    githubUserId: gh.id,
    githubLogin: gh.login,
    ciphertext,
    encryptionKeyVersion: keyVersion,
    scopes: ['repo', 'read:org'],
  });
  await deps.db.insert(repos).values({
    userId,
    githubRepoId: api.id,
    fullName: api.fullName,
    isPrivate: true,
  });
  return { cookie, userId, key, repo: api.fullName };
}

type U = Awaited<ReturnType<typeof setup>>;

async function startRun(u: U, prd: string) {
  const res = await mcpCall(app, u.key, 'start_run', {
    prd,
    repos: [{ fullName: u.repo }],
    accessMode: 'subscription',
  });
  expect(res.error).toBeUndefined();
  return res.result.structuredContent.run.id as string;
}

const usage = async (u: U) => {
  const res = await app.inject({
    method: 'GET',
    url: '/api/v1/usage',
    headers: { cookie: u.cookie },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as UsageView;
};

const H = 3_600_000;

/** A `done` run of the user, copied from `base` (one of theirs), titled `title`. */
async function doneRun(base: string, title: string) {
  const [run] = await deps.db.select().from(runs).where(eq(runs.id, base));
  const {
    id: _id,
    createdAt: _c,
    updatedAt: _u,
    idempotencyKey: _k,
    ...rest
  } = run!;
  const [row] = await deps.db
    .insert(runs)
    .values({ ...rest, title, status: 'done' })
    .returning({ id: runs.id });
  return row!.id;
}

/**
 * `count` `usage_days` rows of the user, each on its own run titled `Run <i>`, updated one a
 * minute back from 11:00 UTC on 2026-11-19; every third row shares the `updated_at` of the one
 * before, so pages have to break ties on `id`. `updated_at` carries microseconds, as Postgres'
 * `now()` would.
 */
async function seedDays(
  u: U,
  count: number,
  base = new Date('2026-11-19T11:00:00Z'),
) {
  const first = fromApiId('run', await startRun(u, '# Seed\n'));
  await deps.db.update(runs).set({ status: 'done' }).where(eq(runs.id, first));
  const values = [];
  let minute = 0;
  for (let i = 0; i < count; i++) {
    if (i % 3 !== 2) minute = i;
    const at = new Date(base.getTime() - minute * 60_000);
    values.push({
      userId: u.userId,
      runId: await doneRun(first, `Run ${i}`),
      day: '2026-11-19',
      ms: (i + 1) * 60_000,
      createdAt: at,
      updatedAt: at,
    });
  }
  const rows = await deps.db
    .insert(usageDays)
    .values(values)
    .returning({ id: usageDays.id });
  await deps.db.execute(
    sql`update usage_days set updated_at = updated_at + interval '123 microseconds' where user_id = ${u.userId}`,
  );
  return rows.map((r) => r.id);
}

describe('GET /api/v1/usage', () => {
  it('gives a new user nothing used, and no limits', async () => {
    const u = await setup();
    expect(await usage(u)).toEqual({
      activeRuns: [],
      entries: [],
      hasMoreEntries: false,
    });
  });

  it('lists the active runs with their time', async () => {
    const u = await setup();
    const id = await startRun(u, '# Active one\n');
    await deps.db
      .update(runs)
      .set({ computeCountingSince: new Date('2026-11-19T11:30:00Z') })
      .where(eq(runs.id, fromApiId('run', id)));
    const view = await usage(u);
    expect(view.activeRuns).toEqual([
      expect.objectContaining({
        id,
        title: 'Active one',
        usedMs: 30 * 60_000,
      }),
    ]);
  });

  it('has one entry per run per day, a failed run’s too', async () => {
    const u = await setup();
    const id = await startRun(u, '# Refunded one\n');
    const runId = fromApiId('run', id);
    await deps.db.insert(usageDays).values([
      { userId: u.userId, runId, day: '2026-11-18', ms: H, updatedAt: new Date('2026-11-18T23:00:00Z') },
      { userId: u.userId, runId, day: '2026-11-19', ms: 12 * 60_000, updatedAt: new Date('2026-11-19T11:00:00Z') },
    ]);
    const done = await doneRun(runId, 'Kept one');
    await deps.db.insert(usageDays).values({
      userId: u.userId,
      runId: done,
      day: '2026-11-19',
      ms: 72 * 60_000,
      updatedAt: new Date('2026-11-19T10:00:00Z'),
    });

    let view = await usage(u);
    expect(view.entries).toEqual([
      { day: '2026-11-19', runId: id, runTitle: 'Refunded one', ms: 12 * 60_000 },
      { day: '2026-11-19', runId: toApiId('run', done), runTitle: 'Kept one', ms: 72 * 60_000 },
      { day: '2026-11-18', runId: id, runTitle: 'Refunded one', ms: H },
    ]);

    await withTx(deps.db, (tx) =>
      endRun(tx, deps, runId, { status: 'failed', endReason: 'internal_error' }),
    );
    view = await usage(u);
    const refunded = view.entries.filter((e) => e.runId === id);
    expect(refunded).toHaveLength(2);
    expect(view.entries.find((e) => e.runId !== id)).toMatchObject({
    });
  });

  it('only the last 30 days, and only the user’s own entries', async () => {
    const u = await setup();
    const other = await setup();
    await seedDays(other, 2);
    const id = fromApiId('run', await startRun(u, '# Old\n'));
    await deps.db.insert(usageDays).values({
      userId: u.userId,
      runId: id,
      day: '2026-10-01',
      ms: H,
      updatedAt: new Date('2026-10-01T10:00:00Z'),
    });
    const view = await usage(u);
    expect(view.entries).toEqual([]);
  });

  it('needs a session', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/usage' });
    expect(res.statusCode).toBe(401);
  });

  it('shows the latest 5 entries and says there are more', async () => {
    const u = await setup();
    await seedDays(u, 6);
    const view = await usage(u);
    expect(view.entries).toHaveLength(5);
    expect(view.hasMoreEntries).toBe(true);
    expect(view.entries[0]).toMatchObject({ runTitle: 'Run 0', ms: 60_000 });
  });
});

const entriesPage = (cookie: string | undefined, query = '') =>
  app.inject({
    method: 'GET',
    url: `/api/v1/usage/entries${query}`,
    headers: cookie ? { cookie } : {},
  });

describe('GET /api/v1/usage/entries', () => {
  it('pages 47 entries 20 at a time with no duplicates or gaps, ties on updated_at included', async () => {
    const u = await setup();
    const ids = await seedDays(u, 47);
    const all = await deps.db
      .select({ id: usageDays.id, runId: usageDays.runId })
      .from(usageDays)
      .where(eq(usageDays.userId, u.userId))
      .orderBy(desc(usageDays.updatedAt), desc(usageDays.id));
    expect(all).toHaveLength(ids.length);

    const pages: UsageEntriesResponse[] = [];
    let cursor: string | null = null;
    do {
      const res = await entriesPage(u.cookie, cursor ? `?cursor=${cursor}` : '');
      expect(res.statusCode).toBe(200);
      const page = res.json() as UsageEntriesResponse;
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor && pages.length < 10);

    expect(pages.map((p) => p.entries.length)).toEqual([20, 20, 7]);
    expect(pages[0]!.nextCursor).toEqual(expect.any(String));
    expect(pages[2]!.nextCursor).toBeNull();
    // Same rows as the table, in order: nothing skipped, nothing repeated.
    const runIds = pages.flatMap((p) => p.entries.map((e) => e.runId));
    expect(runIds).toEqual(all.map((r) => toApiId('run', r.runId!)));
    // Each page starts right after the last row of the one before.
    const cursors = pages.map((p) =>
      JSON.parse(Buffer.from(p.nextCursor ?? 'bnVsbA', 'base64url').toString()),
    );
    expect(cursors[0]).toMatchObject({ id: all[19]!.id });
    expect(cursors[1]).toMatchObject({ id: all[39]!.id });
    expect(pages[0]!.entries[0]).toEqual({
      day: '2026-11-19',
      runId: expect.stringMatching(/^run_/),
      runTitle: 'Run 0',
      ms: 60_000,
    });
  });

  it('a limit picks the page size', async () => {
    const u = await setup();
    await seedDays(u, 4);
    const res = await entriesPage(u.cookie, '?limit=3');
    const page = res.json() as UsageEntriesResponse;
    expect(page.entries).toHaveLength(3);
    const next = (
      await entriesPage(u.cookie, `?limit=3&cursor=${page.nextCursor}`)
    ).json() as UsageEntriesResponse;
    expect(next.entries).toHaveLength(1);
    expect(next.nextCursor).toBeNull();
  });

  it('excludes entries not updated in the last 30 days', async () => {
    const u = await setup();
    await seedDays(u, 2);
    const [old] = await deps.db
      .select({ id: usageDays.id })
      .from(usageDays)
      .where(eq(usageDays.userId, u.userId))
      .orderBy(desc(usageDays.updatedAt))
      .limit(1);
    await deps.db
      .update(usageDays)
      .set({ updatedAt: new Date('2026-10-19T11:59:00Z') })
      .where(eq(usageDays.id, old!.id));
    const page = (await entriesPage(u.cookie)).json() as UsageEntriesResponse;
    expect(page.entries.map((e) => e.runTitle)).toEqual(['Run 1']);
    expect(page.nextCursor).toBeNull();
  });

  it.each(['0', '51', '-1', '2.5', 'abc'])(
    'rejects limit=%s with 400',
    async (limit) => {
      const { cookie } = await signUpAndLogIn(app, deps);
      const res = await entriesPage(cookie, `?limit=${limit}`);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: 'invalid_request' } });
    },
  );

  it('accepts limit 1 and 50', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    expect((await entriesPage(cookie, '?limit=1')).statusCode).toBe(200);
    expect((await entriesPage(cookie, '?limit=50')).statusCode).toBe(200);
  });

  it.each([
    'not-base64!',
    Buffer.from('not json').toString('base64url'),
    Buffer.from(JSON.stringify({ at: 'yesterday', id: 'x' })).toString(
      'base64url',
    ),
    Buffer.from(JSON.stringify({ at: '2026-11-19T11:00:00.000Z' })).toString(
      'base64url',
    ),
  ])('rejects a bad cursor with 400 (%s)', async (cursor) => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await entriesPage(
      cookie,
      `?cursor=${encodeURIComponent(cursor)}`,
    );
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'invalid_cursor' } });
  });

  it('never returns another user’s entries', async () => {
    const a = await setup();
    const b = await setup();
    await seedDays(a, 3);
    await seedDays(b, 25);
    const first = (await entriesPage(a.cookie)).json() as UsageEntriesResponse;
    expect(first.entries).toHaveLength(3);
    expect(first.nextCursor).toBeNull();

    // B's cursor, used by A, still pages A's own rows only.
    const bFirst = (
      await entriesPage(b.cookie, '?limit=1')
    ).json() as UsageEntriesResponse;
    const viaB = (
      await entriesPage(a.cookie, `?limit=50&cursor=${bFirst.nextCursor}`)
    ).json() as UsageEntriesResponse;
    expect(viaB.entries.length).toBeLessThanOrEqual(3);
    const aView = await usage(a);
    expect(aView.entries).toHaveLength(3);
    expect(aView.hasMoreEntries).toBe(false);
  });

  it('needs a session', async () => {
    expect((await entriesPage(undefined)).statusCode).toBe(401);
  });
});
