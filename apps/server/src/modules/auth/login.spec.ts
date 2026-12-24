import { userIdentities, users } from '@graph-execution-cloud/db';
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

const PASSWORD = 'correct horse battery';
const DAY = 24 * 3600 * 1000;
let ipCounter = 0;
const nextIp = () => `10.1.0.${++ipCounter}`;

const login = (email: string, password: string) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password },
    remoteAddress: nextIp(),
  });

const me = (cookie?: string) =>
  app.inject({
    method: 'GET',
    url: '/api/v1/me',
    headers: cookie ? { cookie } : {},
  });

const sessionCookie = (res: Awaited<ReturnType<typeof me>>) =>
  res.cookies.find((c) => c.name === 'gx_session');

describe('POST /api/v1/auth/login', () => {
  it('returns Me and sets an httpOnly, SameSite=Lax session cookie', async () => {
    const { email } = await signUpAndLogIn(app, deps);
    const res = await login(email, PASSWORD);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      email,
      emailVerified: true,
      timezone: null,
    });
    expect(res.json().id).toMatch(/^usr_[0-9a-f]{32}$/);
    const raw = String(res.headers['set-cookie']);
    expect(raw).toContain('gx_session=');
    expect(raw).toContain('HttpOnly');
    expect(raw).toContain('SameSite=Lax');
    expect(raw).toContain('Path=/');
    expect(raw).toContain(`Max-Age=${30 * 24 * 3600}`);
    const [, payload] = sessionCookie(res)!.value.split('.');
    const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString());
    expect(claims.iat).toBe(Math.floor(TEST_START_TIME.getTime() / 1000));
    expect(claims.exp - claims.iat).toBe(30 * 24 * 3600);
    expect(typeof claims.sub).toBe('string');
  });

  it('gives the same 401 invalid_credentials for a wrong password and an unknown email', async () => {
    const { email } = await signUpAndLogIn(app, deps);
    const wrong = await login(email, 'not the right password');
    const unknown = await login('nobody-here@test.dev', PASSWORD);
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json()).toEqual({
      error: {
        code: 'invalid_credentials',
        message: 'Email or password is wrong.',
      },
    });
    expect(unknown.json()).toEqual(wrong.json());
    expect(wrong.cookies.find((c) => c.name === 'gx_session')).toBeUndefined();
  });

  it('lets an unverified user log in', async () => {
    const { cookie } = await signUpAndLogIn(app, deps, { verified: false });
    const res = await me(cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().emailVerified).toBe(false);
  });

  it('refuses a suspended user, and their existing cookie', async () => {
    const { cookie, email, userId } = await signUpAndLogIn(app, deps);
    await deps.db
      .update(users)
      .set({ suspendedAt: deps.clock.now() })
      .where(eq(users.id, userId));
    const res = await login(email, PASSWORD);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('account_suspended');
    const meRes = await me(cookie);
    expect(meRes.statusCode).toBe(403);
    expect(meRes.json().error.code).toBe('account_suspended');
  });
});

describe('GET /api/v1/me', () => {
  it('needs a session', async () => {
    const res = await me();
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({
      error: { code: 'not_logged_in', message: 'Log in to continue.' },
    });
    expect((await me('gx_session=garbage')).statusCode).toBe(401);
  });

  it('reports a Google identity on /me once one exists', async () => {
    const { cookie, userId, email } = await signUpAndLogIn(app, deps);
    await deps.db.insert(userIdentities).values({
      userId,
      provider: 'google',
      subject: 'google-sub-1',
      email: 'g@example.com',
    });
    const res = await me(cookie);
    expect(res.json()).toMatchObject({
      email,
      hasPassword: true,
      google: { email: 'g@example.com' },
    });
    expect(JSON.stringify(res.json())).not.toContain('argon2');
  });

  it('refuses a log-in to an account without a password', async () => {
    const { email, userId } = await signUpAndLogIn(app, deps);
    await deps.db
      .update(users)
      .set({ passwordHash: null })
      .where(eq(users.id, userId));
    const res = await login(email, PASSWORD);
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toEqual({
      code: 'invalid_credentials',
      message: 'Email or password is wrong.',
    });
    expect(String(res.headers['set-cookie'] ?? '')).not.toContain('gx_session');
  });

  it('returns the current user with the cookie', async () => {
    const { cookie, email, userId } = await signUpAndLogIn(app, deps);
    const res = await me(cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      id: `usr_${userId.replace(/-/g, '')}`,
      email,
      emailVerified: true,
      approval: 'approved',
      timezone: null,
      createdAt: expect.any(String),
      hasPassword: true,
      google: null,
    });
    expect(res.json().id).toMatch(/^usr_/);
    expect(sessionCookie(res)).toBeUndefined();
  });

  it('rejects the session once the user is gone', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await deps.db.delete(users).where(eq(users.id, userId));
    expect((await me(cookie)).statusCode).toBe(401);
  });

  it('re-issues a session older than a day, and rejects it after 30 days', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    deps.clock.advance(2 * DAY);
    const res = await me(cookie);
    expect(res.statusCode).toBe(200);
    const fresh = sessionCookie(res);
    expect(fresh).toBeDefined();
    expect(fresh!.value).not.toBe(cookie.slice('gx_session='.length));

    deps.clock.advance(29 * DAY);
    expect((await me(cookie)).statusCode).toBe(401);
    // The re-issued cookie is still good: it was issued 29 days ago.
    expect((await me(`gx_session=${fresh!.value}`)).statusCode).toBe(200);
  });
});

describe('logout', () => {
  it('POST /logout answers 204 and clears the cookie', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(204);
    const raw = String(res.headers['set-cookie']);
    expect(raw).toContain('gx_session=;');
    expect(raw).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/);
  });

  it('POST /logout-everywhere invalidates every existing session', async () => {
    const { cookie, email } = await signUpAndLogIn(app, deps);
    deps.clock.advance(1000);
    const second = sessionCookie(await login(email, PASSWORD))!;
    deps.clock.advance(1000);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout-everywhere',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(204);
    expect(String(res.headers['set-cookie'])).toContain('gx_session=;');
    expect((await me(cookie)).statusCode).toBe(401);
    expect((await me(`gx_session=${second.value}`)).statusCode).toBe(401);
    // A new login afterwards works.
    const again = sessionCookie(await login(email, PASSWORD))!;
    expect((await me(`gx_session=${again.value}`)).statusCode).toBe(200);
  });

  it('POST /logout-everywhere needs a session', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout-everywhere',
    });
    expect(res.statusCode).toBe(401);
  });
});
