import { TERMS_VERSION } from '@graph-execution-cloud/contracts';
import { users } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  runJobsUntilIdle,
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

const PASSWORD = 'correct horse battery';
let ipCounter = 0;
/** Each request from its own address, so the per-IP rate limits don't interfere between tests. */
const nextIp = () => `10.0.0.${++ipCounter}`;

/** Sign-ups accept the terms unless the payload says otherwise. */
const post = (url: string, payload: object, ip = nextIp()) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/auth/${url}`,
    payload: url === 'signup' ? { acceptedTerms: true, ...payload } : payload,
    remoteAddress: ip,
  });

const userByEmail = async (email: string) =>
  (await deps.db.select().from(users).where(eq(users.email, email)))[0];

const sentTo = (email: string) =>
  deps.fakes.email.sent.filter(
    (m) => m.to.toLowerCase() === email.toLowerCase(),
  );

function tokenFrom(text: string): string {
  // The text puts a full stop right after the link: a JWT never ends with one.
  const m =
    /\/verify\?token=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/.exec(
      text,
    );
  if (!m) throw new Error(`no token in: ${text}`);
  return m[1]!;
}

async function signUpAndGetToken(email: string): Promise<string> {
  const res = await post('signup', { email, password: PASSWORD });
  expect(res.statusCode).toBe(201);
  await runJobsUntilIdle(deps);
  const mails = sentTo(email);
  return tokenFrom(mails[mails.length - 1]!.text);
}

const queuedEmails = async () => {
  const { rows } = await deps.pool.query<{ n: string }>(
    `select count(*) as n from graphile_worker.jobs where task_identifier = 'send_email'`,
  );
  return Number(rows[0]!.n);
};

describe('POST /api/v1/auth/signup', () => {
  it('creates an unverified user with an argon2id hash and sends one verification email', async () => {
    const res = await post('signup', {
      email: 'alex@example.com',
      password: PASSWORD,
      timezone: 'Europe/Paris',
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ email: 'alex@example.com' });

    const user = await userByEmail('alex@example.com');
    expect(user).toBeDefined();
    expect(user!.passwordHash!.startsWith('$argon2id$')).toBe(true);
    expect(user!.emailVerifiedAt).toBeNull();
    expect(user!.timezone).toBe('Europe/Paris');
    expect(user!.approval).toBe('approved');
    expect(user!.termsAcceptedAt).toEqual(deps.clock.now());
    expect(user!.termsVersion).toBe(TERMS_VERSION);

    await runJobsUntilIdle(deps);
    const mails = sentTo('alex@example.com');
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe('Verify your email for gx Cloud');
    expect(mails[0]!.text).toContain('http://app.test/verify?token=');
  });

  it('refuses a sign-up that did not accept the terms with 400 invalid_request', async () => {
    for (const acceptedTerms of [undefined, false]) {
      const res = await post('signup', {
        email: 'noterms@example.com',
        password: PASSWORD,
        acceptedTerms,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('invalid_request');
    }
    expect(await userByEmail('noterms@example.com')).toBeUndefined();
  });

  it('ignores a timezone that is not a valid IANA name', async () => {
    const res = await post('signup', {
      email: 'tz@example.com',
      password: PASSWORD,
      timezone: 'Mars/Olympus',
    });
    expect(res.statusCode).toBe(201);
    expect((await userByEmail('tz@example.com'))!.timezone).toBeNull();
  });

  it('rejects the same email in a different case with 409 email_taken', async () => {
    await post('signup', { email: 'sam@example.com', password: PASSWORD });
    const res = await post('signup', {
      email: 'SAM@Example.com',
      password: PASSWORD,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('email_taken');
  });

  it('rejects a password of 11 characters with 400 invalid_request', async () => {
    const res = await post('signup', {
      email: 'short@example.com',
      password: 'a'.repeat(11),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_request');
    expect(await userByEmail('short@example.com')).toBeUndefined();
  });

  it('is rate-limited to 5 per hour per IP', async () => {
    const ip = nextIp();
    for (let i = 0; i < 5; i++) {
      const res = await post(
        'signup',
        { email: `rl${i}@example.com`, password: 'x' },
        ip,
      );
      expect(res.statusCode).toBe(400);
    }
    const res = await post(
      'signup',
      { email: 'rl5@example.com', password: PASSWORD },
      ip,
    );
    expect(res.statusCode).toBe(429);
  });
});

describe('POST /api/v1/auth/verify-email', () => {
  it('verifies the email, and a second use is harmless', async () => {
    const token = await signUpAndGetToken('vera@example.com');

    const res = await post('verify-email', { token });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      email: 'vera@example.com',
      verified: true,
      approval: 'approved',
    });
    const first = (await userByEmail('vera@example.com'))!.emailVerifiedAt;
    expect(first).toEqual(deps.clock.now());

    deps.clock.advance(60_000);
    const again = await post('verify-email', { token });
    expect(again.statusCode).toBe(200);
    expect((await userByEmail('vera@example.com'))!.emailVerifiedAt).toEqual(
      first,
    );
  });

  it('answers 400 link_expired after 24 hours', async () => {
    const token = await signUpAndGetToken('late@example.com');
    deps.clock.advance(25 * 3600 * 1000);
    const res = await post('verify-email', { token });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toEqual({
      code: 'link_expired',
      message: 'This verification link expired. Request a new one.',
    });
    expect((await userByEmail('late@example.com'))!.emailVerifiedAt).toBeNull();
  });

  it('answers 400 link_invalid when the email changed since the link was sent', async () => {
    const token = await signUpAndGetToken('old@example.com');
    await deps.db
      .update(users)
      .set({ email: 'new@example.com' })
      .where(eq(users.email, 'old@example.com'));
    const res = await post('verify-email', { token });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('link_invalid');
    expect((await userByEmail('new@example.com'))!.emailVerifiedAt).toBeNull();
  });

  it('answers 400 link_invalid for a tampered or foreign token', async () => {
    const token = await signUpAndGetToken('tamper@example.com');
    const res = await post('verify-email', {
      token: `${token.slice(0, -2)}xx`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('link_invalid');
    const garbage = await post('verify-email', { token: 'not-a-jwt-at-all' });
    expect(garbage.statusCode).toBe(400);
    expect(garbage.json().error.code).toBe('link_invalid');
  });

  it('stores no token in the database', async () => {
    const token = await signUpAndGetToken('notoken@example.com');
    const { rows } = await deps.pool.query<{ n: string }>(
      `select count(*) as n from users where row_to_json(users)::text like $1`,
      [`%${token.split('.')[2]}%`],
    );
    expect(Number(rows[0]!.n)).toBe(0);
  });
});

describe('POST /api/v1/auth/resend-verification', () => {
  it('answers 200 for an unknown email and queues nothing', async () => {
    await runJobsUntilIdle(deps);
    const before = deps.fakes.email.sent.length;
    const res = await post('resend-verification', {
      email: 'nobody@example.com',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(await queuedEmails()).toBe(0);
    await runJobsUntilIdle(deps);
    expect(deps.fakes.email.sent.length).toBe(before);
  });

  it('queues a new email for an unverified user, once per minute on double clicks', async () => {
    await signUpAndGetToken('again@example.com');
    const ip = nextIp();
    expect(
      (await post('resend-verification', { email: 'Again@example.com' }, ip))
        .statusCode,
    ).toBe(200);
    expect(
      (await post('resend-verification', { email: 'again@example.com' }, ip))
        .statusCode,
    ).toBe(200);
    expect(await queuedEmails()).toBe(1);
    await runJobsUntilIdle(deps);
    const mails = sentTo('again@example.com');
    expect(mails).toHaveLength(2);
    const res = await post('verify-email', {
      token: tokenFrom(mails[1]!.text),
    });
    expect(res.statusCode).toBe(200);
  });

  it('sends nothing for a verified user', async () => {
    const token = await signUpAndGetToken('done@example.com');
    await post('verify-email', { token });
    expect(
      (await post('resend-verification', { email: 'done@example.com' }))
        .statusCode,
    ).toBe(200);
    expect(await queuedEmails()).toBe(0);
  });

  it('is rate-limited to 3 per hour per IP and email', async () => {
    const ip = nextIp();
    for (let i = 0; i < 3; i++) {
      expect(
        (await post('resend-verification', { email: 'limit@example.com' }, ip))
          .statusCode,
      ).toBe(200);
    }
    const res = await post(
      'resend-verification',
      { email: 'LIMIT@example.com' },
      ip,
    );
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toEqual({
      code: 'rate_limited',
      message: 'Too many attempts. Try again in 60 minutes.',
    });
    // Another email from the same address isn't limited.
    expect(
      (await post('resend-verification', { email: 'other@example.com' }, ip))
        .statusCode,
    ).toBe(200);
  });
});
