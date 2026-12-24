import {
  githubConnections,
  runs,
  sandboxes,
  usageLedger,
  userIdentities,
  users,
} from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { vi } from 'vitest';
import {
  createApiKey,
  createTestDeps,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedFullRun, storedKeys } from '../../../test/purge-fixtures.js';
import { buildApp } from '../../app.js';
import { revokeGitHub } from '../github/jobs.js';
import { destroySandbox } from '../sandboxes/jobs.js';

let deps: TestDeps;
let app: FastifyInstance;
let n = 0;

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

/** A logged-in user with a GitHub connection, an ended run, an active run with a live sandbox, and an API key. */
async function setup() {
  const id = 74_000 + ++n;
  const gh = { id, login: `octo-del-${id}`, token: `gho_del_${id}_abcdefghij` };
  deps.fakes.github.addUser(gh);
  const u = await signUpAndLogIn(app, deps, { email: `Del-${id}@Test.dev` });
  await createApiKey(app, u.cookie);

  const ended = await seedFullRun(deps, {
    status: 'done',
    endedAt: TEST_START_TIME,
  });
  const active = await seedFullRun(deps, { status: 'running', endedAt: null });
  for (const r of [ended, active]) {
    await deps.db
      .update(runs)
      .set({ userId: u.userId })
      .where(eq(runs.id, r.run.id));
    await deps.db
      .update(usageLedger)
      .set({ userId: u.userId })
      .where(eq(usageLedger.runId, r.run.id));
    // The seeding users (and their connections, repos) aren't this user's: drop them.
    await deps.db.delete(users).where(eq(users.id, r.user.id));
  }
  const { providerId } = await deps.sandboxes.create({
    runId: active.run.id,
    generation: 2,
    env: {},
    allowOut: [],
    maxLifetimeSeconds: 60,
    resources: { cpu: 2048, memoryMb: 4096, diskGb: 20 },
  });
  await deps.db.insert(sandboxes).values({
    runId: active.run.id,
    generation: 2,
    provider: 'local',
    runTokenHash: Buffer.from(`h-${providerId}`),
    status: 'running',
    providerSandboxId: providerId,
  });
  const enc = deps.crypto.encrypt(gh.token);
  await deps.db.insert(githubConnections).values({
    userId: u.userId,
    githubUserId: gh.id,
    githubLogin: gh.login,
    ciphertext: enc.ciphertext,
    encryptionKeyVersion: enc.keyVersion,
    scopes: ['repo', 'read:org'],
  });
  return {
    ...u,
    gh,
    ended,
    active,
    providerId,
    runIds: [ended.run.id, active.run.id],
  };
}

const del = (cookie: string, confirmEmail: unknown) =>
  app.inject({
    method: 'DELETE',
    url: '/api/v1/account',
    headers: { cookie },
    payload: { confirmEmail },
  });

async function jobs(identifier: string) {
  const { rows } = await deps.pool.query<{ payload: Record<string, unknown> }>(
    `select j.payload from graphile_worker._private_jobs j
     join graphile_worker._private_tasks t on t.id = j.task_id
     where t.identifier = $1`,
    [identifier],
  );
  return rows.map((r) => r.payload);
}

/** Rows referencing the user or one of the runs, in every public table. */
async function leftovers(
  userId: string,
  runIds: string[],
): Promise<Record<string, number>> {
  const { rows: cols } = await deps.pool.query<{
    table_name: string;
    column_name: string;
  }>(
    `select table_name, column_name from information_schema.columns
     where table_schema = 'public' and column_name in ('user_id', 'run_id')`,
  );
  const out: Record<string, number> = {};
  for (const c of cols) {
    const ids = c.column_name === 'user_id' ? [userId] : runIds;
    const { rows } = await deps.pool.query<{ n: string }>(
      `select count(*) as n from "${c.table_name}" where "${c.column_name}" = any($1::uuid[])`,
      [ids],
    );
    if (Number(rows[0]!.n) > 0)
      out[`${c.table_name}.${c.column_name}`] = Number(rows[0]!.n);
  }
  const { rows: u } = await deps.pool.query(
    `select 1 from users where id = $1`,
    [userId],
  );
  if (u.length) out.users = u.length;
  const { rows: r } = await deps.pool.query(
    `select 1 from runs where id = any($1::uuid[])`,
    [runIds],
  );
  if (r.length) out.runs = r.length;
  return out;
}

describe('DELETE /api/v1/account', () => {
  it('the wrong email → 400 confirmation_mismatch, nothing deleted', async () => {
    const s = await setup();
    const res = await del(s.cookie, 'someone-else@test.dev');
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: 'confirmation_mismatch',
      message: 'Type your account email exactly to confirm.',
    });
    expect(
      await deps.db.select().from(users).where(eq(users.id, s.userId)),
    ).toHaveLength(1);
    expect(
      (
        await deps.db.select().from(runs).where(eq(runs.id, s.active.run.id))
      )[0]!.status,
    ).toBe('running');
  });

  it('204: no rows left, jobs queued with self-contained payloads, cookie cleared; the jobs then succeed', async () => {
    const s = await setup();
    const res = await del(s.cookie, s.email.toUpperCase());
    expect(res.statusCode).toBe(204);

    const cookie = res.cookies.find((c) => c.name === 'gx_session');
    expect(cookie?.value).toBe('');
    expect(await leftovers(s.userId, s.runIds)).toEqual({});
    for (const id of s.runIds)
      expect(await storedKeys(deps.store, id)).toEqual([]);

    const revoke = (await jobs('revoke_github')).filter(
      (p) => p.userId === s.userId,
    );
    expect(revoke).toHaveLength(1);
    expect(revoke[0]).toMatchObject({
      tokenCiphertext: expect.any(String),
      keyVersion: 1,
    });
    const destroys = (await jobs('destroy_sandbox')).filter(
      (p) => p.runId === s.active.run.id,
    );
    expect(destroys).toContainEqual({
      runId: s.active.run.id,
      generation: 2,
      sandboxId: expect.any(String),
      providerId: s.providerId,
      reason: 'account_deleted',
    });

    // The handlers work although every row is gone.
    const grant = vi.spyOn(deps.github, 'revokeGrant');
    await revokeGitHub(revoke[0] as never, deps);
    expect(grant).toHaveBeenCalledWith(s.gh.token);
    expect(await deps.github.checkToken(s.gh.token)).toBe('revoked');
    for (const p of destroys) await destroySandbox(p as never, deps);
    expect(deps.fakes.sandboxes.sandboxes.has(s.providerId)).toBe(false);

    // Logged out.
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { cookie: s.cookie },
    });
    expect(me.statusCode).toBe(401);
  });

  it('removes the identities too', async () => {
    const s = await signUpAndLogIn(app, deps);
    await deps.db.insert(userIdentities).values({
      userId: s.userId,
      provider: 'google',
      subject: `g-del-${s.userId}`,
      email: s.email,
    });
    expect((await del(s.cookie, s.email)).statusCode).toBe(204);
    expect(
      await deps.db
        .select()
        .from(userIdentities)
        .where(eq(userIdentities.userId, s.userId)),
    ).toEqual([]);
  });

  it('needs a login and a confirmEmail', async () => {
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: '/api/v1/account',
          payload: { confirmEmail: 'x' },
        })
      ).statusCode,
    ).toBe(401);
    const s = await signUpAndLogIn(app, deps);
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/v1/account',
      headers: { cookie: s.cookie },
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });
});
