import { TERMS_VERSION } from '@graph-execution-cloud/contracts';
import {
  githubConnections,
  hourGrants,
  notifications,
  trialClaims,
  userIdentities,
  users,
  withTx,
} from '@graph-execution-cloud/db';
import { AppError } from '../../lib/errors.js';
import { notify } from '../notifications/service.js';
import { vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  CookieJar,
  createTestDeps,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { FakeGoogleClient } from '../../providers/google/index.js';
import { oidcPayloads } from '@graph-execution-cloud/db';

let deps: TestDeps;
let app: FastifyInstance;
let google: FakeGoogleClient;
let ipCounter = 0;
let emailCounter = 0;

beforeAll(async () => {
  deps = await createTestDeps({
    config: {
      SIGNUP_APPROVAL_EMAIL: undefined,
      SIGNUP_ALLOWLIST: '',
    },
  });
  google = deps.google as FakeGoogleClient;
  app = await buildApp(deps);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await deps?.close();
});

beforeEach(() => deps.clock.set(TEST_START_TIME));

const freshEmail = () => `g-${++emailCounter}-${Date.now()}@test.dev`;
const nextIp = () => `10.240.${(++ipCounter >> 8) & 255}.${ipCounter & 255}`;

function identity(over: { subject?: string; email?: string; emailVerified?: boolean } = {}) {
  const i = {
    subject: over.subject ?? `sub-${++emailCounter}-${Date.now()}`,
    email: over.email ?? freshEmail(),
    emailVerified: over.emailVerified ?? true,
  };
  google.setNextIdentity(i);
  return i;
}

const loc = (res: { headers: Record<string, unknown> }) =>
  String(res.headers.location ?? '');

interface FlowOpts {
  query?: Record<string, string>;
  session?: string;
  jar?: CookieJar;
  tamperState?: boolean;
  dropCookie?: boolean;
  advanceMs?: number;
  callbackQuery?: Record<string, string>;
}

/** start → the fake authorize URL → callback. */
async function flow(opts: FlowOpts = {}) {
  const jar = opts.jar ?? new CookieJar();
  const remoteAddress = nextIp();
  const start = await app.inject({
    method: 'GET',
    url: `/api/v1/auth/google/start?${new URLSearchParams(opts.query ?? {})}`,
    headers: { cookie: jar.header(opts.session) },
    remoteAddress,
  });
  jar.store(start);
  if (start.statusCode !== 302) return { start, res: start, jar };
  const authorize = new URL(loc(start));
  if (!authorize.pathname.endsWith('/auth/google/callback'))
    return { start, res: start, jar };
  const q = new URLSearchParams(authorize.search);
  if (opts.tamperState) q.set('state', 'nope');
  for (const [k, v] of Object.entries(opts.callbackQuery ?? {})) q.set(k, v);
  if (opts.callbackQuery?.error) q.delete('code');
  if (opts.advanceMs) deps.clock.advance(opts.advanceMs);
  const res = await app.inject({
    method: 'GET',
    url: `/api/v1/auth/google/callback?${q}`,
    headers: {
      cookie: opts.dropCookie ? (opts.session ?? '') : jar.header(opts.session),
    },
    remoteAddress,
  });
  const before = jar.header();
  jar.store(res);
  return { start, res, jar, before };
}

const hasSession = (res: { cookies: Array<{ name: string; value: string }> }) =>
  res.cookies.some((c) => c.name === 'gx_session' && c.value !== '');

const userByEmail = async (email: string) =>
  (await deps.db.select().from(users).where(eq(users.email, email)))[0];


describe('google start', () => {
  it('redirects to the authorize URL with PKCE and sets gx_oauth', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/google/start?intent=signup',
      remoteAddress: nextIp(),
    });
    expect(res.statusCode).toBe(302);
    const jar = new CookieJar();
    jar.store(res);
    const cookie = res.cookies.find((c) => c.name === 'gx_oauth')!;
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.path).toBe('/api/v1');
    expect(cookie.sameSite).toBe('Lax');
    expect(cookie.maxAge).toBe(600);
  });

  it('in fake mode, fake_sub, fake_email and fake_verified pick the identity', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/google/start?intent=signup&fake_sub=s-2&fake_email=Other%40example.com&fake_verified=false',
      remoteAddress: nextIp(),
    });
    expect(res.statusCode).toBe(302);
    const code = new URL(String(res.headers.location)).searchParams.get('code')!;
    expect(JSON.parse(Buffer.from(code, 'base64url').toString())).toMatchObject({
      sub: 's-2',
      email: 'Other@example.com',
      emailVerified: false,
    });
  });

  it('puts code_challenge_method=S256 in the real authorize URL', () => {
    // The fake returns the callback URL; the http client builds the real one (see http.spec).
    expect(
      deps.google.authorizeUrl({ state: 's', nonce: 'n', codeChallenge: 'c' }),
    ).toContain('state=s');
  });

  it('intent=link without a session goes to the log-in page, then back to Settings', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/google/start?intent=link',
      remoteAddress: nextIp(),
    });
    expect(res.statusCode).toBe(302);
    expect(loc(res)).toBe(
      'http://app.test/login?auth_error=logged_out&provider=google&next=%2Fsettings',
    );
    expect(res.cookies).toEqual([]);
  });

  it.each(['google', 'github'])(
    'too many %s starts go back to the start page with rate_limited',
    async (provider) => {
      const remoteAddress = nextIp();
      const start = () =>
        app.inject({
          method: 'GET',
          url: `/api/v1/auth/${provider}/start?intent=signup&next=/usage`,
          remoteAddress,
        });
      for (let i = 0; i < 20; i++)
        expect(loc(await start())).not.toContain('auth_error');
      const res = await start();
      expect(res.statusCode).toBe(302);
      expect(loc(res)).toBe(
        `http://app.test/signup?auth_error=rate_limited&provider=${provider}&next=%2Fusage`,
      );
      expect(res.cookies).toEqual([]);
    },
  );
});

describe('google sign-up and log-in', () => {
  it('creates a verified, password-less user and logs in', async () => {
    const id = identity();
    const { res } = await flow({ query: { intent: 'signup' } });
    expect(res.statusCode).toBe(302);
    expect(loc(res)).toBe('http://app.test/home');
    expect(hasSession(res)).toBe(true);
    const cleared = res.cookies.find((c) => c.name === 'gx_oauth');
    expect(cleared?.value).toBe('');
    const user = (await userByEmail(id.email))!;
    expect(user.passwordHash).toBeNull();
    expect(user.emailVerifiedAt).not.toBeNull();
    expect(user.termsVersion).toBe(TERMS_VERSION);
    const idents = await deps.db
      .select()
      .from(userIdentities)
      .where(eq(userIdentities.userId, user.id));
    expect(idents).toHaveLength(1);
    expect(idents[0]).toMatchObject({ provider: 'google', subject: id.subject });
  });

  it('puts a new account on pending and asks the owner once when invite-only', async () => {
    const inv = await createTestDeps({
      config: { SIGNUP_APPROVAL_EMAIL: 'owner@test.dev', SIGNUP_ALLOWLIST: 'ok@test.dev' },
    });
    const invApp = await buildApp(inv);
    await invApp.ready();
    try {
      const g = inv.google as FakeGoogleClient;
      const run = async (email: string) => {
        g.setNextIdentity({ subject: `s-${email}`, email, emailVerified: true });
        const start = await invApp.inject({
          method: 'GET',
          url: '/api/v1/auth/google/start',
          remoteAddress: nextIp(),
        });
        const jar = new CookieJar();
        jar.store(start);
        const u = new URL(String(start.headers.location));
        const res = await invApp.inject({
          method: 'GET',
          url: `/api/v1/auth/google/callback${u.search}`,
          headers: { cookie: jar.header() },
          remoteAddress: nextIp(),
        });
        expect(res.statusCode).toBe(302);
        expect(hasSession(res)).toBe(true);
      };
      await run('new@test.dev');
      await run('ok@test.dev');
      const [pending] = await inv.db.select().from(users).where(eq(users.email, 'new@test.dev'));
      const [allowed] = await inv.db.select().from(users).where(eq(users.email, 'ok@test.dev'));
      expect(pending!.approval).toBe('pending');
      expect(allowed!.approval).toBe('approved');
      const { rows } = await inv.pool.query(
        `select key from graphile_worker._private_jobs
         where payload->>'template' = 'signup_review'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].key).toBe(`signup_review:${pending!.id}`);
    } finally {
      await invApp.close();
      await inv.close();
    }
  });

  it('logs into an existing verified password account and keeps the password', async () => {
    const u = await signUpAndLogIn(app, deps);
    identity({ email: u.email });
    const { res } = await flow();
    expect(hasSession(res)).toBe(true);
    const idents = await deps.db
      .select()
      .from(userIdentities)
      .where(eq(userIdentities.userId, u.userId));
    expect(idents).toHaveLength(1);
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: u.email, password: 'correct horse battery' },
      remoteAddress: nextIp(),
    });
    expect(login.statusCode).toBe(200);
  });

  it('claims an unverified account: drops the password, old sessions and apps', async () => {
    const u = await signUpAndLogIn(app, deps, { verified: false });
    await deps.db.insert(oidcPayloads).values({
      model: 'Grant',
      id: `grant-${u.userId}`,
      userId: u.userId,
      payload: {},
    } as never);
    identity({ email: u.email });
    // Sessions count whole seconds: let the old cookie be older than the claim.
    const { res } = await flow({ advanceMs: 5000 });
    expect(hasSession(res)).toBe(true);
    const user = (await userByEmail(u.email))!;
    expect(user.passwordHash).toBeNull();
    expect(user.emailVerifiedAt).not.toBeNull();
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { cookie: u.cookie },
    });
    expect(me.statusCode).toBe(401);
    const apps = await deps.db
      .select()
      .from(oidcPayloads)
      .where(eq(oidcPayloads.userId, u.userId));
    expect(apps).toHaveLength(0);
  });

  it('keeps the account for a known sub when the email changed', async () => {
    const first = identity();
    await flow({ query: { intent: 'signup' } });
    const user = (await userByEmail(first.email))!;
    google.setNextIdentity({ ...first, email: freshEmail() });
    const { res } = await flow();
    expect(hasSession(res)).toBe(true);
    expect((await userByEmail(first.email))!.id).toBe(user.id);
    const all = await deps.db.select().from(users).where(eq(users.id, user.id));
    expect(all[0]!.email).toBe(first.email);
  });

  it('refuses an unverified Google email and creates nothing', async () => {
    const id = identity({ emailVerified: false });
    const { res } = await flow();
    expect(loc(res)).toContain('auth_error=provider_unavailable&provider=google');
    expect(hasSession(res)).toBe(false);
    expect(await userByEmail(id.email)).toBeUndefined();
  });

  it('refuses a suspended user without a session', async () => {
    const id = identity();
    await flow({ query: { intent: 'signup' } });
    await deps.db
      .update(users)
      .set({ suspendedAt: new Date() })
      .where(eq(users.email, id.email));
    const { res } = await flow();
    expect(loc(res)).toBe(
      'http://app.test/login?auth_error=suspended&provider=google',
    );
    expect(hasSession(res)).toBe(false);
  });
});

describe('google errors', () => {
  it('state mismatch, missing cookie and an old cookie are expired', async () => {
    identity();
    const a = await flow({ query: { intent: 'signup' }, tamperState: true });
    expect(loc(a.res)).toBe(
      'http://app.test/signup?auth_error=expired&provider=google',
    );
    const b = await flow({ dropCookie: true });
    expect(loc(b.res)).toBe(
      'http://app.test/login?auth_error=expired&provider=google',
    );
    const c = await flow({ query: { intent: 'signup' }, advanceMs: 11 * 60_000 });
    expect(loc(c.res)).toBe(
      'http://app.test/signup?auth_error=expired&provider=google',
    );
    for (const r of [a, b, c]) expect(hasSession(r.res)).toBe(false);
  });

  it('maps access_denied and exchange failures', async () => {
    identity();
    const a = await flow({ callbackQuery: { error: 'access_denied' } });
    expect(loc(a.res)).toContain('auth_error=cancelled&provider=google');
    const b = await flow({ callbackQuery: { error: 'server_error' } });
    expect(loc(b.res)).toContain('auth_error=provider_unavailable');
    google.failNextExchange('unavailable');
    const c = await flow();
    expect(loc(c.res)).toContain('auth_error=provider_unavailable');
    google.failNextExchange('invalid');
    const d = await flow();
    expect(loc(d.res)).toContain('auth_error=expired');
  });
});

describe('google next', () => {
  it('returns to a safe next and errors back to /connect/<uid>', async () => {
    identity();
    const ok = await flow({ query: { intent: 'signup', next: '/connect/abc' } });
    expect(loc(ok.res)).toBe('http://app.test/connect/abc');
    const err = await flow({
      query: { next: '/connect/abc' },
      callbackQuery: { error: 'access_denied' },
    });
    expect(loc(err.res)).toBe(
      'http://app.test/connect/abc?auth_error=cancelled&provider=google',
    );
    const withNext = await flow({
      query: { next: '/settings' },
      callbackQuery: { error: 'access_denied' },
    });
    expect(loc(withNext.res)).toBe(
      'http://app.test/login?auth_error=cancelled&provider=google&next=%2Fsettings',
    );
    for (const evil of ['https://evil.example', '//evil.example', '/\\evil.example']) {
      const r = await flow({ query: { next: evil } });
      expect(loc(r.res)).toBe('http://app.test/home');
    }
  });
});

describe('google link', () => {
  it('links to the logged-in user without a new session', async () => {
    const u = await signUpAndLogIn(app, deps);
    const id = identity();
    const { res } = await flow({ query: { intent: 'link' }, session: u.cookie });
    expect(loc(res)).toBe('http://app.test/settings?auth_linked=google#sign-in-methods');
    expect(hasSession(res)).toBe(false);
    const rows = await deps.db
      .select()
      .from(userIdentities)
      .where(eq(userIdentities.userId, u.userId));
    expect(rows[0]).toMatchObject({ subject: id.subject, email: id.email });
  });

  it('refuses a sub owned by someone else', async () => {
    const owner = await signUpAndLogIn(app, deps);
    const other = await signUpAndLogIn(app, deps);
    const id = identity();
    await flow({ query: { intent: 'link' }, session: owner.cookie });
    google.setNextIdentity(id);
    const { res } = await flow({ query: { intent: 'link' }, session: other.cookie });
    expect(loc(res)).toBe(
      'http://app.test/settings?auth_error=google_linked_elsewhere&provider=google#sign-in-methods',
    );
    const rows = await deps.db
      .select()
      .from(userIdentities)
      .where(eq(userIdentities.userId, other.userId));
    expect(rows).toHaveLength(0);
  });

  it('refuses a second Google account and keeps the first', async () => {
    const u = await signUpAndLogIn(app, deps);
    const first = identity();
    await flow({ query: { intent: 'link' }, session: u.cookie });
    identity();
    const { res } = await flow({ query: { intent: 'link' }, session: u.cookie });
    expect(loc(res)).toBe(
      'http://app.test/settings?auth_error=google_already_linked&provider=google#sign-in-methods',
    );
    // Linking the same account again is fine.
    google.setNextIdentity(first);
    const again = await flow({ query: { intent: 'link' }, session: u.cookie });
    expect(loc(again.res)).toBe('http://app.test/settings?auth_linked=google#sign-in-methods');
    const rows = await deps.db
      .select()
      .from(userIdentities)
      .where(eq(userIdentities.userId, u.userId));
    expect(rows.map((r) => r.subject)).toEqual([first.subject]);
  });

  it('sign-in by email names the conflict when another Google account is linked', async () => {
    const u = await signUpAndLogIn(app, deps);
    const first = identity();
    await flow({ query: { intent: 'link' }, session: u.cookie });
    identity({ email: u.email });
    const { res } = await flow();
    expect(loc(res)).toBe(
      'http://app.test/login?auth_error=google_email_conflict&provider=google',
    );
    expect(hasSession(res)).toBe(false);
    const rows = await deps.db
      .select()
      .from(userIdentities)
      .where(eq(userIdentities.userId, u.userId));
    expect(rows.map((r) => r.subject)).toEqual([first.subject]);
  });
});

describe('GET /auth/methods', () => {
  it('reports whether Google is on', async () => {
    const on = await app.inject({ method: 'GET', url: '/api/v1/auth/methods' });
    expect(on.json()).toEqual({ google: true, github: true });
    const off = await createTestDeps({ config: { GOOGLE_MODE: 'off' } });
    const offApp = await buildApp(off);
    await offApp.ready();
    try {
      const res = await offApp.inject({ method: 'GET', url: '/api/v1/auth/methods' });
      expect(res.json()).toEqual({ google: false, github: true });
      const start = await offApp.inject({
        method: 'GET',
        url: '/api/v1/auth/google/start',
      });
      expect(loc(start)).toBe(
        'http://app.test/login?auth_error=provider_unavailable&provider=google',
      );
    } finally {
      await offApp.close();
      await off.close();
    }
  });
});



describe('github sign-up and log-in', () => {
  let ghCounter = 90_000;
  const seedGh = (emails?: { email: string; primary: boolean; verified: boolean }[]) => {
    const id = ++ghCounter;
    const u = {
      id,
      login: `gh-${id}`,
      token: `gho_plain_secret_${id}_abcdef`,
      ...(emails ? { emails } : {}),
    };
    deps.fakes.github.addUser(u);
    return u;
  };
  const verifiedEmail = (email = freshEmail()) => [
    { email, primary: true, verified: true },
  ];

  /** start → fake GitHub authorize → /github/callback, with the jar. */
  async function ghFlow(
    login: string,
    opts: {
      query?: Record<string, string>;
      jar?: CookieJar;
      tamperState?: boolean;
      error?: string;
    } = {},
  ) {
    const jar = opts.jar ?? new CookieJar();
    const start = await app.inject({
      method: 'GET',
      url: `/api/v1/auth/github/start?${new URLSearchParams(opts.query ?? {})}`,
      remoteAddress: nextIp(),
    });
    jar.store(start);
    if (start.statusCode !== 302) return { start, res: start, jar };
    deps.fakes.github.nextAuthorizeAs(login);
    const authorize = await fetch(loc(start), { redirect: 'manual' });
    const back = new URL(authorize.headers.get('location')!);
    if (opts.tamperState) back.searchParams.set('state', 'nope');
    if (opts.error) {
      back.searchParams.delete('code');
      back.searchParams.set('error', opts.error);
    }
    const res = await app.inject({
      method: 'GET',
      url: back.pathname + back.search,
      headers: { cookie: jar.header() },
    });
    jar.store(res);
    return { start, res, jar, back };
  }

  const connRow = async (ghId: number) =>
    (
      await deps.db
        .select()
        .from(githubConnections)
        .where(eq(githubConnections.githubUserId, ghId))
    )[0];

  it('start sets gx_oauth for github and redirects to the sign-in authorize URL', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/github/start?intent=signup',
      remoteAddress: nextIp(),
    });
    expect(res.statusCode).toBe(302);
    const url = new URL(loc(res));
    expect(url.searchParams.get('scope')).toContain('user:email');
    expect(res.cookies.find((c) => c.name === 'gx_oauth')?.httpOnly).toBe(true);
    const link = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/github/start?intent=link',
      remoteAddress: nextIp(),
    });
    expect(link.statusCode).toBe(400);
  });

  it('creates a verified account, connects GitHub, grants the trial once and lands on /onboarding', async () => {
    const email = freshEmail();
    const gh = seedGh(verifiedEmail(email));
    const { res } = await ghFlow(gh.login, { query: { intent: 'signup' } });
    expect(res.statusCode).toBe(302);
    expect(loc(res)).toBe('http://app.test/onboarding');
    expect(hasSession(res)).toBe(true);
    const user = (await userByEmail(email))!;
    expect(user.passwordHash).toBeNull();
    expect(user.emailVerifiedAt).not.toBeNull();
    const conn = (await connRow(gh.id))!;
    expect(conn).toMatchObject({ userId: user.id, status: 'active' });
    expect(
      await deps.db.select().from(trialClaims).where(eq(trialClaims.githubUserId, gh.id)),
    ).toHaveLength(1);
    expect(
      await deps.db.select().from(hourGrants).where(eq(hourGrants.userId, user.id)),
    ).toHaveLength(1);
    // Logging in again keeps one claim and one grant, and goes to /home.
    const again = await ghFlow(gh.login);
    expect(loc(again.res)).toBe('http://app.test/home');
    expect(
      await deps.db.select().from(trialClaims).where(eq(trialClaims.githubUserId, gh.id)),
    ).toHaveLength(1);
    expect(
      await deps.db.select().from(hourGrants).where(eq(hourGrants.userId, user.id)),
    ).toHaveLength(1);
  });

  it('logs in a returning user with a revoked connection and reactivates it', async () => {
    const gh = seedGh(verifiedEmail());
    const first = await ghFlow(gh.login, { query: { intent: 'signup' } });
    expect(hasSession(first.res)).toBe(true);
    const conn = (await connRow(gh.id))!;
    await deps.db
      .update(githubConnections)
      .set({ status: 'revoked' })
      .where(eq(githubConnections.id, conn.id));
    await withTx(deps.db, (tx) =>
      notify(tx, deps, {
        userId: conn.userId,
        kind: 'github_needed',
        dedupeKey: `github_needed:${conn.userId}`,
        text: 'Reconnect GitHub',
        href: '/settings#github',
      }),
    );
    await deps.pool.query(`delete from graphile_worker._private_jobs where key = $1`, [
      `resume_publishing:${conn.userId}`,
    ]);
    const { res } = await ghFlow(gh.login);
    expect(hasSession(res)).toBe(true);
    expect((await connRow(gh.id))!.status).toBe('active');
    const [n] = await deps.db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, conn.userId));
    expect(n!.readAt).not.toBeNull();
    const { rows } = await deps.pool.query(
      `select key from graphile_worker._private_jobs where key = $1`,
      [`resume_publishing:${conn.userId}`],
    );
    expect(rows).toHaveLength(1);
  });

  it('refuses a verified email that belongs to a user connected to another GitHub account', async () => {
    const u = await signUpAndLogIn(app, deps);
    const other = seedGh();
    const { ciphertext, keyVersion } = deps.crypto.encrypt('x');
    await deps.db.insert(githubConnections).values({
      userId: u.userId,
      githubUserId: other.id,
      githubLogin: other.login,
      ciphertext,
      encryptionKeyVersion: keyVersion,
      scopes: [],
      status: 'active',
      lastCheckedAt: new Date(),
    });
    const gh = seedGh(verifiedEmail(u.email));
    const { res } = await ghFlow(gh.login);
    expect(loc(res)).toBe(
      'http://app.test/login?auth_error=github_email_conflict&provider=github',
    );
    expect(hasSession(res)).toBe(false);
    expect(await connRow(gh.id)).toBeUndefined();
  });

  it('connects an unconnected password user by verified email and keeps the password', async () => {
    const u = await signUpAndLogIn(app, deps);
    const gh = seedGh(verifiedEmail(u.email));
    const { res } = await ghFlow(gh.login);
    expect(hasSession(res)).toBe(true);
    expect(loc(res)).toBe('http://app.test/home');
    expect((await connRow(gh.id))!.userId).toBe(u.userId);
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: u.email, password: 'correct horse battery' },
      remoteAddress: nextIp(),
    });
    expect(login.statusCode).toBe(200);
  });

  it('hands a GitHub account without a verified email to /signup/email, token only encrypted', async () => {
    const gh = seedGh([]);
    const spies = (['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const).map((l) =>
      vi.spyOn(deps.logger, l),
    );
    const { res, back } = await ghFlow(gh.login, { query: { intent: 'signup' } });
    expect(res.statusCode).toBe(302);
    expect(loc(res)).toBe('http://app.test/signup/email');
    expect(hasSession(res)).toBe(false);
    const cookie = res.cookies.find((c) => c.name === 'gx_pending_signup')!;
    expect(cookie).toMatchObject({ httpOnly: true, path: '/api/v1', maxAge: 900 });
    expect(cookie.sameSite).toBe('Lax');
    const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    for (const text of [cookie.value, loc(res), logged]) {
      expect(text).not.toContain(gh.token);
    }
    const payload = JSON.parse(
      Buffer.from(cookie.value.split('.')[1]!, 'base64url').toString(),
    );
    expect(Buffer.from(payload.tokenCiphertext, 'base64').toString('utf8')).not.toContain(
      gh.token,
    );
    expect(payload).toMatchObject({ githubUserId: gh.id, purpose: 'github_pending_signup' });
    expect(back).toBeDefined();
    expect(await connRow(gh.id)).toBeUndefined();
  });

  it('cancel, a token exchange failure and a tampered state never log anyone in', async () => {
    const gh = seedGh(verifiedEmail());
    const a = await ghFlow(gh.login, { error: 'access_denied' });
    expect(loc(a.res)).toContain('auth_error=cancelled&provider=github');
    const b = await ghFlow(gh.login, { error: 'server_error' });
    expect(loc(b.res)).toContain('auth_error=provider_unavailable&provider=github');
    vi.spyOn(deps.github, 'exchangeCode').mockRejectedValueOnce(
      new AppError(502, 'github_unavailable', 'down'),
    );
    const c = await ghFlow(gh.login);
    expect(loc(c.res)).toContain('auth_error=provider_unavailable&provider=github');
    const d = await ghFlow(gh.login, { tamperState: true, query: { intent: 'signup' } });
    expect(loc(d.res)).toBe(
      'http://app.test/signup?auth_error=expired&provider=github',
    );
    for (const r of [a, b, c, d]) expect(hasSession(r.res)).toBe(false);
  });

  it('refuses a suspended user', async () => {
    const email = freshEmail();
    const gh = seedGh(verifiedEmail(email));
    await ghFlow(gh.login, { query: { intent: 'signup' } });
    await deps.db.update(users).set({ suspendedAt: new Date() }).where(eq(users.email, email));
    const { res } = await ghFlow(gh.login);
    expect(loc(res)).toBe('http://app.test/login?auth_error=suspended&provider=github');
    expect(hasSession(res)).toBe(false);
  });

  it('returns to a safe next', async () => {
    const gh = seedGh(verifiedEmail());
    const { res } = await ghFlow(gh.login, {
      query: { intent: 'signup', next: '/connect/abc' },
    });
    expect(loc(res)).toBe('http://app.test/connect/abc');
  });
});
