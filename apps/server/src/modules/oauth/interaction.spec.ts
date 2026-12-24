import { users } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  CookieJar,
  OAUTH_REDIRECT_URI,
  OAUTH_STATE,
  oauthAuthorize,
  oauthFollow,
  oauthRegister,
  createTestDeps,
  signUpAndLogIn,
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

const EXPIRED_MESSAGE =
  'This connection request expired. Start again from your app.';

/** A registered client and a fresh interaction for it; `jar` holds the library's cookies. */
async function startInteraction() {
  const clientId = await oauthRegister(app);
  const jar = new CookieJar();
  const { uid } = await oauthAuthorize(app, deps, { clientId, jar });
  if (!uid) throw new Error('no interaction');
  return { clientId, jar, uid };
}

const call = (
  method: 'GET' | 'POST',
  url: string,
  jar: CookieJar,
  cookie?: string,
) => app.inject({ method, url, headers: { cookie: jar.header(cookie) } });

describe('GET /oidc/interaction/:uid', () => {
  it('sends a logged-in user without a grant to the Allow page', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { jar, uid } = await startInteraction();
    const res = await call('GET', `/oidc/interaction/${uid}`, jar, cookie);
    expect([302, 303]).toContain(res.statusCode);
    expect(res.headers.location).toBe(`http://app.test/connect/${uid}`);
  });

  it('sends a visitor without a session to the Allow page', async () => {
    const { jar, uid } = await startInteraction();
    const res = await call('GET', `/oidc/interaction/${uid}`, jar);
    expect([302, 303]).toContain(res.statusCode);
    expect(res.headers.location).toBe(`http://app.test/connect/${uid}`);
  });

  it('sends an unknown uid to the expired page', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/oidc/interaction/nope',
    });
    expect([302, 303]).toContain(res.statusCode);
    expect(res.headers.location).toBe('http://app.test/connect/expired');
  });

  it('sends a uid that does not match the interaction cookie to the expired page', async () => {
    const { jar } = await startInteraction();
    const res = await call('GET', '/oidc/interaction/other', jar);
    expect(res.headers.location).toBe('http://app.test/connect/expired');
  });
});

describe('GET /oidc/interaction/:uid/details', () => {
  it('describes the request', async () => {
    const { cookie, email } = await signUpAndLogIn(app, deps);
    const { jar, uid } = await startInteraction();
    const res = await call(
      'GET',
      `/oidc/interaction/${uid}/details`,
      jar,
      cookie,
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      clientName: 'Claude',
      clientUri: null,
      redirectHost: 'claude.ai',
      scopes: expect.arrayContaining(['mcp']),
      email,
    });
  });

  it('defaults the client name', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res0 = await app.inject({
      method: 'POST',
      url: '/oidc/reg',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({
        redirect_uris: [OAUTH_REDIRECT_URI],
        token_endpoint_auth_method: 'none',
      }),
      remoteAddress: '10.247.0.1',
    });
    const jar = new CookieJar();
    const { uid } = await oauthAuthorize(app, deps, {
      clientId: res0.json().client_id,
      jar,
    });
    const res = await call(
      'GET',
      `/oidc/interaction/${uid}/details`,
      jar,
      cookie,
    );
    expect(res.json().clientName).toBe('An MCP app');
  });

  it('needs a session', async () => {
    const { jar, uid } = await startInteraction();
    const res = await call('GET', `/oidc/interaction/${uid}/details`, jar);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('not_logged_in');
  });

  it('answers 404 interaction_expired for an unknown uid', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await app.inject({
      method: 'GET',
      url: '/oidc/interaction/nope/details',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toEqual({
      code: 'interaction_expired',
      message: EXPIRED_MESSAGE,
    });
  });

  it('answers 404 interaction_expired once the interaction expired', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { jar, uid } = await startInteraction();
    const before = deps.clock.now();
    deps.clock.advance(601_000);
    try {
      const res = await call(
        'GET',
        `/oidc/interaction/${uid}/details`,
        jar,
        cookie,
      );
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('interaction_expired');
    } finally {
      deps.clock.set(before);
    }
  });
});

describe("the provider's own login session", () => {
  /** Allow once in `jar`, so the jar holds the library's session cookie afterwards. */
  async function approveOnce(cookie: string) {
    const { clientId, jar, uid } = await startInteraction();
    const confirm = await call(
      'POST',
      `/oidc/interaction/${uid}/confirm`,
      jar,
      cookie,
    );
    jar.store(confirm);
    expect(confirm.statusCode).toBe(200);
    const callback = await oauthFollow(
      app,
      deps,
      confirm.json().redirectTo,
      jar,
    );
    expect(callback.startsWith(OAUTH_REDIRECT_URI)).toBe(true);
    expect(new URL(callback).searchParams.get('code')).toBeTruthy();
    return { clientId, jar };
  }

  it('never finishes /oidc/auth by itself: without a gx session the user gets the Allow page', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { clientId, jar } = await approveOnce(cookie);

    // Same browser, no `prompt=consent`, gx session gone (logged out).
    const again = await oauthAuthorize(app, deps, { clientId, jar });
    expect(again.location.startsWith(OAUTH_REDIRECT_URI)).toBe(false);
    expect(again.uid).toBeTruthy();
    const res = await call('GET', `/oidc/interaction/${again.uid}`, jar);
    expect(res.headers.location).toBe(`http://app.test/connect/${again.uid}`);
  });

  it('with the gx session and a grant, the interaction finishes by itself', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { clientId, jar } = await approveOnce(cookie);

    const again = await oauthAuthorize(app, deps, { clientId, jar });
    expect(again.uid).toBeTruthy();
    const res = await call(
      'GET',
      `/oidc/interaction/${again.uid}`,
      jar,
      cookie,
    );
    jar.store(res);
    const callback = await oauthFollow(
      app,
      deps,
      String(res.headers.location),
      jar,
    );
    const params = new URL(callback).searchParams;
    expect(params.get('code')).toBeTruthy();
    expect(params.get('state')).toBe(OAUTH_STATE);
  });

  it('prompt=none without the gx session answers login_required', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { clientId, jar } = await approveOnce(cookie);
    const again = await oauthAuthorize(app, deps, {
      clientId,
      jar,
      prompt: 'none',
    });
    const params = new URL(again.location).searchParams;
    expect(again.location.startsWith(OAUTH_REDIRECT_URI)).toBe(true);
    expect(params.get('error')).toBe('login_required');
    expect(params.get('code')).toBeNull();
  });
});

describe('suspended users', () => {
  it('get 403 account_suspended on details and confirm', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const { jar, uid } = await startInteraction();
    await deps.db
      .update(users)
      .set({ suspendedAt: deps.clock.now() })
      .where(eq(users.id, userId));
    for (const [method, path] of [
      ['GET', 'details'],
      ['POST', 'confirm'],
    ] as const) {
      const res = await call(
        method,
        `/oidc/interaction/${uid}/${path}`,
        jar,
        cookie,
      );
      expect(res.statusCode, path).toBe(403);
      expect(res.json().error.code).toBe('account_suspended');
    }
    // And the interaction doesn't finish by itself for them.
    const res = await call('GET', `/oidc/interaction/${uid}`, jar, cookie);
    expect(res.headers.location).toBe(`http://app.test/connect/${uid}`);
  });
});

describe('POST /oidc/interaction/:uid/abort', () => {
  it('ends at the redirect URI with access_denied', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { jar, uid } = await startInteraction();
    const res = await call(
      'POST',
      `/oidc/interaction/${uid}/abort`,
      jar,
      cookie,
    );
    expect(res.statusCode).toBe(200);
    const { redirectTo } = res.json();
    expect(redirectTo).toMatch(/^http:\/\/api\.test\/oidc\/auth\//);
    const final = new URL(await oauthFollow(app, deps, redirectTo, jar));
    expect(final.origin + final.pathname).toBe(OAUTH_REDIRECT_URI);
    expect(final.searchParams.get('error')).toBe('access_denied');
    expect(final.searchParams.get('state')).toBe(OAUTH_STATE);
  });

  it('needs a session', async () => {
    const { jar, uid } = await startInteraction();
    const res = await call('POST', `/oidc/interaction/${uid}/abort`, jar);
    expect(res.statusCode).toBe(401);
  });
});

describe('CORS', () => {
  it('allows credentialed preflights to the interaction routes from APP_URL', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/oidc/interaction/x/confirm',
      headers: {
        origin: 'http://app.test',
        'access-control-request-method': 'POST',
      },
    });
    expect(res.statusCode).toBeLessThan(300);
    expect(res.headers['access-control-allow-origin']).toBe('http://app.test');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('does not allow other origins', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/oidc/interaction/x/confirm',
      headers: {
        origin: 'http://evil.example',
        'access-control-request-method': 'POST',
      },
    });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('keeps /api/* CORS as it was', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/api-keys',
      headers: {
        origin: 'http://app.test',
        'access-control-request-method': 'DELETE',
      },
    });
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers['access-control-allow-methods']).toBe(
      'GET, POST, PUT, PATCH, DELETE',
    );
  });

  it('leaves the rest of /oidc without CORS', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/oidc/jwks',
      headers: { origin: 'http://app.test' },
    });
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });
});
