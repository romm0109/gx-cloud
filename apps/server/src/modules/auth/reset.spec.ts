import { users } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  runJobsUntilIdle,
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
const INVALID = {
  error: {
    code: 'reset_link_invalid',
    message: 'This reset link expired or was already used. Request a new one.',
  },
};
let ipCounter = 0;
const nextIp = () => `10.4.0.${++ipCounter}`;

const resetMails = (email: string) =>
  deps.fakes.email.sent.filter(
    (m) =>
      m.to.toLowerCase() === email.toLowerCase() &&
      m.subject === 'Reset your gx Cloud password',
  );

const requestReset = (email: string) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/auth/reset-request',
    payload: { email },
    remoteAddress: nextIp(),
  });

const reset = (token: string, password = NEW_PASSWORD) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/auth/reset',
    payload: { token, password },
    remoteAddress: nextIp(),
  });

const login = (email: string, password: string) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password },
    remoteAddress: nextIp(),
  });

/** Requests a reset for `email` and returns the token from the emailed link. */
async function resetToken(email: string): Promise<string> {
  const res = await requestReset(email);
  expect(res.statusCode).toBe(200);
  await runJobsUntilIdle(deps);
  const mail = resetMails(email).at(-1);
  if (!mail) throw new Error('no reset email');
  const link = mail.text.match(/http\S+?(?=\.?\s|\.?$)/)![0];
  return new URL(link).searchParams.get('token')!;
}

describe('POST /api/v1/auth/reset-request', () => {
  it('emails a reset link to an existing user', async () => {
    const { email } = await signUpAndLogIn(app, deps);
    const res = await requestReset(email.toUpperCase());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    await runJobsUntilIdle(deps);
    const mails = resetMails(email);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.text).toContain('http://app.test/reset/new?token=');
    expect(mails[0]!.html).toContain('http://app.test/reset/new?token=');
  });

  it('answers 200 for an unknown email, and sends nothing', async () => {
    const before = deps.fakes.email.sent.length;
    const res = await requestReset('nobody-at-all@test.dev');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    await runJobsUntilIdle(deps);
    expect(
      deps.fakes.email.sent
        .slice(before)
        .filter((m) => m.to === 'nobody-at-all@test.dev'),
    ).toHaveLength(0);
  });

  it('sends nothing to a suspended account', async () => {
    const { email, userId } = await signUpAndLogIn(app, deps);
    await deps.db
      .update(users)
      .set({ suspendedAt: deps.clock.now() })
      .where(eq(users.id, userId));
    expect((await requestReset(email)).statusCode).toBe(200);
    await runJobsUntilIdle(deps);
    expect(resetMails(email)).toHaveLength(0);
  });

  it('allows 3 requests an hour per address', async () => {
    const { email } = await signUpAndLogIn(app, deps);
    const send = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/reset-request',
        payload: { email },
        remoteAddress: '10.4.9.9',
      });
    for (let i = 0; i < 3; i++) expect((await send()).statusCode).toBe(200);
    expect((await send()).statusCode).toBe(429);
  });
});

describe('POST /api/v1/auth/reset', () => {
  it('sets the new password: it works and the old one does not', async () => {
    const { email } = await signUpAndLogIn(app, deps);
    const token = await resetToken(email);
    const res = await reset(token);
    expect(res.statusCode).toBe(204);
    expect(String(res.headers['set-cookie'])).toContain('gx_session=;');
    expect((await login(email, NEW_PASSWORD)).statusCode).toBe(200);
    expect((await login(email, OLD_PASSWORD)).statusCode).toBe(401);
  });

  it('works only once', async () => {
    const { email } = await signUpAndLogIn(app, deps);
    const token = await resetToken(email);
    expect((await reset(token)).statusCode).toBe(204);
    const again = await reset(token, 'yet another password 7');
    expect(again.statusCode).toBe(400);
    expect(again.json()).toEqual(INVALID);
  });

  it('logs out every existing session', async () => {
    const { email, cookie } = await signUpAndLogIn(app, deps);
    const token = await resetToken(email);
    deps.clock.advance(5_000);
    expect((await reset(token)).statusCode).toBe(204);
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { cookie },
    });
    expect(me.statusCode).toBe(401);
  });

  it('refuses a link older than 1 hour', async () => {
    const { email } = await signUpAndLogIn(app, deps);
    const token = await resetToken(email);
    deps.clock.advance(61 * 60 * 1000);
    const res = await reset(token);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual(INVALID);
    expect((await login(email, OLD_PASSWORD)).statusCode).toBe(200);
  });

  it('refuses a tampered link', async () => {
    const { email } = await signUpAndLogIn(app, deps);
    const token = await resetToken(email);
    const [h, p, sig] = token.split('.');
    const tampered = `${h}.${p}.${sig!.slice(0, -4)}${sig!.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA'}`;
    const res = await reset(tampered);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual(INVALID);
    const garbage = await reset('not-a-jwt-at-all');
    expect(garbage.statusCode).toBe(400);
    expect(garbage.json()).toEqual(INVALID);
  });

  it('verifies an unverified email', async () => {
    const { email, userId } = await signUpAndLogIn(app, deps, {
      verified: false,
    });
    const token = await resetToken(email);
    expect((await reset(token)).statusCode).toBe(204);
    const [row] = await deps.db
      .select()
      .from(users)
      .where(eq(users.id, userId));
    expect(row!.emailVerifiedAt).not.toBeNull();
  });

  it('rejects a short password with 400', async () => {
    const { email } = await signUpAndLogIn(app, deps);
    const token = await resetToken(email);
    const res = await reset(token, 'short');
    expect(res.statusCode).toBe(400);
  });
});

describe('password reset for an account without a password', () => {
  it('sets a password once, and the link then stops working', async () => {
    const { email, userId } = await signUpAndLogIn(app, deps);
    await deps.db
      .update(users)
      .set({ passwordHash: null })
      .where(eq(users.id, userId));
    const token = await resetToken(email);
    expect((await reset(token)).statusCode).toBe(204);
    const res = await login(email, NEW_PASSWORD);
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { cookie },
    });
    expect(meRes.json().hasPassword).toBe(true);
    const again = await reset(token);
    expect(again.statusCode).toBe(400);
    expect(again.json()).toEqual(INVALID);
  });
});
