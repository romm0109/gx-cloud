import { githubConnections, trialClaims } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  CookieJar,
  createTestDeps,
  runJobsUntilIdle,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';

let deps: TestDeps;
let app: FastifyInstance;
let ipCounter = 0;
let counter = 0;

beforeAll(async () => {
  deps = await createTestDeps({
    config: { SIGNUP_APPROVAL_EMAIL: undefined, SIGNUP_ALLOWLIST: '' },
  });
  app = await buildApp(deps);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await deps?.close();
});

beforeEach(() => deps.clock.set(TEST_START_TIME));

const nextIp = () => `10.250.${(++ipCounter >> 8) & 255}.${ipCounter & 255}`;
const freshEmail = () => `se-${++counter}-${Date.now()}@test.dev`;
const loc = (res: { headers: Record<string, unknown> }) =>
  String(res.headers.location ?? '');

/** A GitHub user with no verified email, run through start and callback: a pending cookie. */
async function pendingFlow() {
  const id = 70_000 + ++counter;
  const gh = {
    id,
    login: `gh-se-${id}`,
    token: `gho_plain_secret_${id}_abcdef`,
    emails: [],
  };
  deps.fakes.github.addUser(gh);
  const jar = new CookieJar();
  const start = await app.inject({
    method: 'GET',
    url: '/api/v1/auth/github/start?intent=signup',
    remoteAddress: nextIp(),
  });
  jar.store(start);
  deps.fakes.github.nextAuthorizeAs(gh.login);
  const authorize = await fetch(loc(start), { redirect: 'manual' });
  const back = new URL(authorize.headers.get('location')!);
  const res = await app.inject({
    method: 'GET',
    url: back.pathname + back.search,
    headers: { cookie: jar.header() },
  });
  jar.store(res);
  expect(loc(res)).toBe('http://app.test/signup/email');
  return { gh, jar };
}

const postEmail = (email: string, jar?: CookieJar) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/auth/signup/email',
    payload: { email },
    headers: jar ? { cookie: jar.header() } : {},
    remoteAddress: nextIp(),
  });

/** Queued `send_email` jobs for one template. */
const emailJobs = async (template: string) =>
  (
    await deps.pool.query<{ payload: { template?: string; to?: string } }>(
      `select j.payload from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = 'send_email'`,
    )
  ).rows.filter((r) => r.payload.template === template);

describe('POST /api/v1/auth/signup/email', () => {
  it('creates the account, connects GitHub, grants the trial and queues the verify email', async () => {
    const { gh, jar } = await pendingFlow();
    const email = freshEmail();
    const res = await postEmail(email, jar);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      email,
      emailVerified: false,
      hasPassword: false,
    });
    const verify = (await emailJobs('verify_email')).filter(
      (j) => j.payload.to === email,
    );
    expect(verify).toHaveLength(1);

    const [conn] = await deps.db
      .select()
      .from(githubConnections)
      .where(eq(githubConnections.githubUserId, gh.id));
    expect(conn).toMatchObject({ status: 'active', githubLogin: gh.login });
    const claims = await deps.db
      .select()
      .from(trialClaims)
      .where(eq(trialClaims.githubUserId, gh.id));
    expect(claims).toHaveLength(1);
    expect(claims[0]!.userId).toBe(conn!.userId);

    const pending = res.cookies.find((c) => c.name === 'gx_pending_signup');
    expect(pending?.value ?? '').toBe('');
    expect(res.cookies.find((c) => c.name === 'gx_session')?.value).toBeTruthy();

    expect(res.body).not.toContain(gh.token);
    for (const c of res.cookies) expect(c.value).not.toContain(gh.token);
  });

  it('answers 400 link_invalid once the cookie is 16 minutes old, and a fresh flow works', async () => {
    const stale = await pendingFlow();
    deps.clock.advance(16 * 60_000);
    const res = await postEmail(freshEmail(), stale.jar);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toEqual({
      code: 'link_invalid',
      message: 'This sign-up expired. Continue with GitHub again.',
    });
    const fresh = await pendingFlow();
    expect((await postEmail(freshEmail(), fresh.jar)).statusCode).toBe(201);
  });

  it('answers 400 link_invalid without a cookie', async () => {
    const res = await postEmail(freshEmail());
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('link_invalid');
  });

  it('answers 409 email_taken for a registered email and creates nothing', async () => {
    const taken = await signUpAndLogIn(app, deps);
    const { gh, jar } = await pendingFlow();
    const res = await postEmail(taken.email.toUpperCase(), jar);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: 'email_taken',
      message:
        'That email is already registered. Log in, then connect GitHub in Settings.',
    });
    expect(
      await deps.db
        .select()
        .from(githubConnections)
        .where(eq(githubConnections.githubUserId, gh.id)),
    ).toHaveLength(0);
  });

  it('answers 400 link_invalid when the GitHub account is already connected', async () => {
    const { jar } = await pendingFlow();
    expect((await postEmail(freshEmail(), jar)).statusCode).toBe(201);
    const again = await postEmail(freshEmail(), jar);
    expect(again.statusCode).toBe(400);
    expect(again.json().error.code).toBe('link_invalid');
  });

  describe('with SIGNUP_APPROVAL_EMAIL', () => {
    beforeAll(() => {
      deps.config.SIGNUP_APPROVAL_EMAIL = 'owner@test.dev';
    });
    afterAll(() => {
      deps.config.SIGNUP_APPROVAL_EMAIL = undefined;
    });

    it('queues the review only once the email is verified, exactly once', async () => {
      const { jar } = await pendingFlow();
      const email = freshEmail();
      expect((await postEmail(email, jar)).statusCode).toBe(201);
      const reviews = async () =>
        (await emailJobs('signup_review')).length;
      const reviewsBefore = await reviews();
      await runJobsUntilIdle(deps);
      const mail = deps.fakes.email.sent.filter((m) => m.to === email);
      expect(mail).toHaveLength(1);
      expect(await reviews()).toBe(reviewsBefore);

      const token = /\/verify\?token=([\w-]+\.[\w-]+\.[\w-]+)/.exec(
        mail[0]!.text,
      )![1]!;
      const verify = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-email',
        payload: { token },
        remoteAddress: nextIp(),
      });
      expect(verify.statusCode).toBe(200);
      expect(await reviews()).toBe(reviewsBefore + 1);
    });
  });
});
