import { users } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  runJobsUntilIdle,
  signUpAndLogIn,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { onAllowlist } from '../../lib/approval.js';

/** Invite-only sign-up: `SIGNUP_APPROVAL_EMAIL` and `SIGNUP_ALLOWLIST`. */

const OWNER = 'owner@example.com';
const PASSWORD = 'correct horse battery';

let deps: TestDeps;
let app: FastifyInstance;

beforeAll(async () => {
  deps = await createTestDeps({
    config: {
      SIGNUP_APPROVAL_EMAIL: OWNER,
      SIGNUP_ALLOWLIST: '*@friends.dev, VIP@example.com',
    },
  });
  app = await buildApp(deps);
  await app.ready();
});

afterEach(() => {
  deps.config.SIGNUP_APPROVAL_EMAIL = OWNER;
});

afterAll(async () => {
  await app?.close();
  await deps?.close();
});

let ipCounter = 0;
const nextIp = () => `10.1.0.${++ipCounter}`;

const post = (url: string, payload: object, cookie?: string) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/auth/${url}`,
    payload,
    remoteAddress: nextIp(),
    headers: cookie ? { cookie } : {},
  });

const get = (url: string, cookie: string) =>
  app.inject({ method: 'GET', url: `/api/v1${url}`, headers: { cookie } });

const userByEmail = async (email: string) =>
  (await deps.db.select().from(users).where(eq(users.email, email)))[0]!;

const mailsTo = (email: string) =>
  deps.fakes.email.sent.filter(
    (m) => m.to.toLowerCase() === email.toLowerCase(),
  );

function tokenAfter(path: string, text: string): string {
  const m = new RegExp(
    `${path}\\?token=([A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+)`,
  ).exec(text);
  if (!m) throw new Error(`no ${path} token in: ${text}`);
  return m[1]!;
}

/** Signs up and verifies through the API, then returns the owner's review token. */
async function signUpAndVerify(email: string): Promise<string | null> {
  const res = await post('signup', {
    email,
    password: PASSWORD,
    acceptedTerms: true,
  });
  expect(res.statusCode).toBe(201);
  await runJobsUntilIdle(deps);
  const verify = tokenAfter('/verify', mailsTo(email).at(-1)!.text);
  const ownerMailsBefore = mailsTo(OWNER).length;
  const verified = await post('verify-email', { token: verify });
  expect(verified.statusCode).toBe(200);
  await runJobsUntilIdle(deps);
  const ownerMails = mailsTo(OWNER);
  if (ownerMails.length === ownerMailsBefore) return null;
  expect(ownerMails).toHaveLength(ownerMailsBefore + 1);
  return tokenAfter('/signup-review', ownerMails.at(-1)!.text);
}

async function logIn(email: string): Promise<string> {
  const res = await post('login', { email, password: PASSWORD });
  expect(res.statusCode).toBe(200);
  const session = res.cookies.find((c) => c.name === 'gx_session')!;
  return `gx_session=${session.value}`;
}

describe('sign-up approval', () => {
  it('keeps a new account pending and emails the owner once its email is verified', async () => {
    const res = await post('signup', {
      email: 'wait@example.com',
      password: PASSWORD,
      acceptedTerms: true,
    });
    expect(res.statusCode).toBe(201);
    await runJobsUntilIdle(deps);
    // Nothing reaches the owner before the email is verified.
    expect(mailsTo(OWNER)).toHaveLength(0);
    expect((await userByEmail('wait@example.com')).approval).toBe('pending');

    const verify = tokenAfter('/verify', mailsTo('wait@example.com')[0]!.text);
    const verified = await post('verify-email', { token: verify });
    expect(verified.json()).toEqual({
      email: 'wait@example.com',
      verified: true,
      approval: 'pending',
    });
    // Verifying again sends no second request.
    await post('verify-email', { token: verify });
    await runJobsUntilIdle(deps);
    const toOwner = mailsTo(OWNER);
    expect(toOwner).toHaveLength(1);
    expect(toOwner[0]!.subject).toBe('New gx Cloud sign-up: wait@example.com');
    expect(toOwner[0]!.text).toContain('http://app.test/signup-review?token=');
  });

  it('lets a pending user log in and read /me, and refuses everything else with 403 account_pending', async () => {
    await signUpAndVerify('pending@example.com');
    const cookie = await logIn('pending@example.com');

    const me = await get('/me', cookie);
    expect(me.statusCode).toBe(200);
    expect(me.json().approval).toBe('pending');

    const keys = await get('/api-keys', cookie);
    expect(keys.statusCode).toBe(403);
    expect(keys.json().error.code).toBe('account_pending');
  });

  it('approves from the review link: the user gets in and gets one email', async () => {
    const token = (await signUpAndVerify('yes@example.com'))!;
    const cookie = await logIn('yes@example.com');

    const peek = await post('signup-review', { token });
    expect(peek.json()).toEqual({
      email: 'yes@example.com',
      approval: 'pending',
    });

    const res = await post('signup-review', { token, decision: 'approve' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      email: 'yes@example.com',
      approval: 'approved',
    });
    // Approving twice sends nothing more.
    await post('signup-review', { token, decision: 'approve' });
    await runJobsUntilIdle(deps);
    const mails = mailsTo('yes@example.com').filter(
      (m) => m.subject === 'Your gx Cloud account is ready',
    );
    expect(mails).toHaveLength(1);
    expect(mails[0]!.text).toContain('http://app.test/login');

    expect((await get('/me', cookie)).json().approval).toBe('approved');
    expect((await get('/api-keys', cookie)).statusCode).toBe(200);
  });

  it('rejects from the review link: 403 account_rejected', async () => {
    const token = (await signUpAndVerify('no@example.com'))!;
    const res = await post('signup-review', { token, decision: 'reject' });
    expect(res.json()).toEqual({
      email: 'no@example.com',
      approval: 'rejected',
    });

    const cookie = await logIn('no@example.com');
    expect((await get('/me', cookie)).json().approval).toBe('rejected');
    const keys = await get('/api-keys', cookie);
    expect(keys.statusCode).toBe(403);
    expect(keys.json().error.code).toBe('account_rejected');
  });

  it('answers 400 link_invalid for a tampered token and link_expired after 30 days', async () => {
    const token = (await signUpAndVerify('late@example.com'))!;
    const tampered = await post('signup-review', {
      token: `${token.slice(0, -2)}xx`,
      decision: 'approve',
    });
    expect(tampered.statusCode).toBe(400);
    expect(tampered.json().error.code).toBe('link_invalid');
    // A verification token is not a review token.
    await post('signup', {
      email: 'other@example.com',
      password: PASSWORD,
      acceptedTerms: true,
    });
    await runJobsUntilIdle(deps);
    const verify = tokenAfter('/verify', mailsTo('other@example.com')[0]!.text);
    const wrong = await post('signup-review', {
      token: verify,
      decision: 'approve',
    });
    expect(wrong.json().error.code).toBe('link_invalid');

    deps.clock.advance(31 * 24 * 3600 * 1000);
    const late = await post('signup-review', { token, decision: 'approve' });
    expect(late.statusCode).toBe(400);
    expect(late.json().error.code).toBe('link_expired');
    expect((await userByEmail('late@example.com')).approval).toBe('pending');
  });

  it('lets allowlisted emails in without asking the owner', async () => {
    expect(await signUpAndVerify('ana@Friends.dev')).toBeNull();
    expect((await userByEmail('ana@friends.dev')).approval).toBe('approved');
    expect(await signUpAndVerify('vip@example.com')).toBeNull();
    expect((await userByEmail('vip@example.com')).approval).toBe('approved');
  });

  it('refuses the MCP API of a rejected account', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps, {
      email: 'mcp@friends.dev',
    });
    const { key } = await createApiKey(app, cookie);
    await deps.db
      .update(users)
      .set({ approval: 'rejected' })
      .where(eq(users.id, userId));
    const res = await mcpCall(app, key, 'whoami');
    expect(res.status).toBe(403);
    expect(res.error?.code).toBe('account_rejected');
  });

  it('with SIGNUP_APPROVAL_EMAIL unset, lets everyone in, waiting accounts too', async () => {
    await signUpAndVerify('early@example.com');
    const cookie = await logIn('early@example.com');
    expect((await get('/api-keys', cookie)).statusCode).toBe(403);

    deps.config.SIGNUP_APPROVAL_EMAIL = undefined;
    expect((await get('/me', cookie)).json().approval).toBe('approved');
    expect((await get('/api-keys', cookie)).statusCode).toBe(200);

    const before = mailsTo(OWNER).length;
    expect(await signUpAndVerify('open@example.com')).toBeNull();
    expect((await userByEmail('open@example.com')).approval).toBe('approved');
    expect(mailsTo(OWNER)).toHaveLength(before);
  });
});

describe('onAllowlist', () => {
  const config = {
    SIGNUP_APPROVAL_EMAIL: OWNER,
    SIGNUP_ALLOWLIST: ' *@acme.io ,bob@x.com,',
  };
  it.each([
    ['bob@x.com', true],
    ['BOB@X.com', true],
    ['ann@acme.io', true],
    ['ann@sub.acme.io', false],
    ['ann@notacme.io', false],
    ['bob@x.com.evil', false],
  ])('%s → %s', (email, expected) => {
    expect(onAllowlist(config, email)).toBe(expected);
  });
});
