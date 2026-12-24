import { users } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  mcpCall,
  oauthConnect,
  oauthRefresh,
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

const OLD_PASSWORD = 'correct horse battery';
const NEW_PASSWORD = 'a brand new password 42';
let ipCounter = 0;
const nextIp = () => `10.7.0.${++ipCounter}`;

const changePassword = (cookie: string | undefined, payload: unknown) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/auth/change-password',
    headers: cookie ? { cookie } : {},
    payload: payload as object,
    remoteAddress: nextIp(),
  });

const login = (email: string, password: string) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password },
    remoteAddress: nextIp(),
  });

const me = (cookie: string) =>
  app.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie } });

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = ([] as string[]).concat(
    (res.headers['set-cookie'] as string | string[] | undefined) ?? [],
  );
  const last = raw.filter((c) => c.startsWith('gx_session=')).at(-1);
  if (!last) throw new Error('no gx_session cookie');
  return last.split(';')[0]!;
}

describe('POST /api/v1/auth/change-password', () => {
  it('changes the password, keeps this browser logged in and ends other sessions', async () => {
    const { cookie, email } = await signUpAndLogIn(app, deps);
    deps.clock.advance(1000);
    const other = sessionCookie(await login(email, OLD_PASSWORD));
    deps.clock.advance(1000);

    const res = await changePassword(cookie, {
      currentPassword: OLD_PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(res.statusCode).toBe(204);

    expect((await me(sessionCookie(res))).statusCode).toBe(200);
    expect((await me(cookie)).statusCode).toBe(401);
    expect((await me(other)).statusCode).toBe(401);
    expect((await login(email, OLD_PASSWORD)).statusCode).toBe(401);
    expect((await login(email, NEW_PASSWORD)).statusCode).toBe(200);
  });

  it('keeps connected apps: they refresh and go on working', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const conn = await oauthConnect(app, deps, { cookie });
    deps.clock.advance(1000);

    const res = await changePassword(cookie, {
      currentPassword: OLD_PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(res.statusCode).toBe(204);

    // The access token from before the change stops, like every session...
    expect((await mcpCall(app, conn.accessToken, 'whoami')).status).toBe(401);
    // ...but the grant stays, so the app gets a new one with its refresh token.
    const refresh = await oauthRefresh(app, {
      clientId: conn.clientId,
      refreshToken: conn.refreshToken,
    });
    expect(refresh.status).toBe(200);
    const call = await mcpCall(
      app,
      String(refresh.body.access_token),
      'whoami',
    );
    expect(call.status).toBe(200);
    expect(call.error).toBeUndefined();
    const apps = await app.inject({
      method: 'GET',
      url: '/api/v1/connected-apps',
      headers: { cookie: sessionCookie(res) },
    });
    expect(apps.json().items).toHaveLength(1);
  });

  it('refuses a wrong current password and keeps the old one', async () => {
    const { cookie, email } = await signUpAndLogIn(app, deps);
    const res = await changePassword(cookie, {
      currentPassword: 'not my password at all',
      newPassword: NEW_PASSWORD,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: {
        code: 'wrong_password',
        message: "That isn't your current password.",
      },
    });
    expect((await me(cookie)).statusCode).toBe(200);
    expect((await login(email, OLD_PASSWORD)).statusCode).toBe(200);
  });

  it('refuses a new password shorter than 12 characters', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await changePassword(cookie, {
      currentPassword: OLD_PASSWORD,
      newPassword: 'short pw',
    });
    expect(res.statusCode).toBe(400);
  });

  it('needs a session', async () => {
    const res = await changePassword(undefined, {
      currentPassword: OLD_PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('change-password without a password', () => {
  it('answers 400 no_password', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await deps.db
      .update(users)
      .set({ passwordHash: null })
      .where(eq(users.id, userId));
    const res = await changePassword(cookie, {
      currentPassword: 'anything at all',
      newPassword: NEW_PASSWORD,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toEqual({
      code: 'no_password',
      message: "You don't have a password yet. Use Set a password.",
    });
  });
});
