import {
  githubConnections,
  userIdentities,
  users,
} from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';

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

async function setup(opts: {
  password: boolean;
  github?: boolean;
  google?: boolean;
}) {
  const u = await signUpAndLogIn(app, deps);
  if (!opts.password)
    await deps.db
      .update(users)
      .set({ passwordHash: null })
      .where(eq(users.id, u.userId));
  if (opts.google !== false)
    await deps.db.insert(userIdentities).values({
      userId: u.userId,
      provider: 'google',
      subject: `g-${u.userId}`,
      email: u.email,
    });
  if (opts.github) {
    const enc = deps.crypto.encrypt('gho_identities_token');
    await deps.db.insert(githubConnections).values({
      userId: u.userId,
      githubUserId: Math.floor(Math.random() * 1e9),
      githubLogin: `octo-${u.userId.slice(0, 8)}`,
      ciphertext: enc.ciphertext,
      encryptionKeyVersion: enc.keyVersion,
      scopes: ['repo'],
      status: 'revoked',
    });
  }
  return u;
}

const unlink = (cookie: string) =>
  app.inject({
    method: 'DELETE',
    url: '/api/v1/auth/identities/google',
    headers: { cookie },
  });

const identities = (userId: string) =>
  deps.db
    .select()
    .from(userIdentities)
    .where(eq(userIdentities.userId, userId));

describe('DELETE /api/v1/auth/identities/google', () => {
  it('refuses when it is the last way in', async () => {
    const u = await setup({ password: false });
    const res = await unlink(u.cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: 'last_sign_in_method',
      message:
        "Set a password or connect GitHub first, or you won't be able to log in.",
    });
    expect(await identities(u.userId)).toHaveLength(1);
  });

  it('unlinks when the user has a password', async () => {
    const u = await setup({ password: true });
    expect((await unlink(u.cookie)).statusCode).toBe(204);
    expect(await identities(u.userId)).toHaveLength(0);
  });

  it('unlinks when there is no password but a GitHub connection (even revoked)', async () => {
    const u = await setup({ password: false, github: true });
    expect((await unlink(u.cookie)).statusCode).toBe(204);
    expect(await identities(u.userId)).toHaveLength(0);
  });

  it('is a 204 when nothing is linked', async () => {
    const u = await setup({ password: true, google: false });
    expect((await unlink(u.cookie)).statusCode).toBe(204);
  });
});
