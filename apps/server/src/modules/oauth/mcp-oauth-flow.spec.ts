import { oidcPayloads } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import {
  CookieJar,
  OAUTH_REDIRECT_URI,
  OAUTH_STATE,
  createTestDeps,
  mcpCall,
  mcpListTools,
  oauthAuthorize,
  oauthConnect,
  oauthFollow,
  oauthRefresh,
  oauthRegister,
  oauthToken,
  pkcePair,
  signUpAndLogIn,
  type TestDeps,
} from '../../../test/helpers.js';

/**
 * An MCP client connecting over OAuth, end to end over HTTP: discovery, registration,
 * `/oidc/auth` with PKCE, the interaction with a gx session, Allow, the resume redirects, the
 * code at the callback, the token exchange, `/mcp` calls with the token and refresh rotation.
 */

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

const RESOURCE = 'http://api.test/mcp';
const DAY_MS = 86_400_000;

/** Runs `/oidc/auth` through Allow and returns the code at the callback and the verifier. */
async function authorizeToCode(cookie: string, clientId: string) {
  const jar = new CookieJar();
  const { verifier, challenge } = pkcePair();
  const { uid } = await oauthAuthorize(app, deps, { clientId, jar, challenge });
  const confirm = await app.inject({
    method: 'POST',
    url: `/oidc/interaction/${uid}/confirm`,
    headers: { cookie: jar.header(cookie) },
  });
  expect(confirm.statusCode).toBe(200);
  const callback = new URL(
    await oauthFollow(app, deps, confirm.json().redirectTo, jar),
  );
  expect(callback.origin + callback.pathname).toBe(OAUTH_REDIRECT_URI);
  expect(callback.searchParams.get('state')).toBe(OAUTH_STATE);
  return { code: callback.searchParams.get('code')!, verifier };
}

const exchange = (clientId: string, code: string, verifier: string) =>
  oauthToken(app, {
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: OAUTH_REDIRECT_URI,
    client_id: clientId,
    resource: RESOURCE,
  });

describe('connecting an MCP client', () => {
  it('discovers the authorization server from /mcp', async () => {
    const prm = await app.inject({
      method: 'GET',
      url: '/.well-known/oauth-protected-resource/mcp',
    });
    const [issuer] = prm.json().authorization_servers;
    expect(issuer).toBe('http://api.test/oidc');
    const as = await app.inject({
      method: 'GET',
      url: '/.well-known/oauth-authorization-server/oidc',
    });
    expect(as.json().registration_endpoint).toBe('http://api.test/oidc/reg');
  });

  it('first connect asks for approval, then issues tokens', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const result = await oauthConnect(app, deps, { cookie });
    expect(result.prompted).toBe(true);
    expect(result.tokens).toMatchObject({
      token_type: 'Bearer',
      expires_in: 3600,
      access_token: expect.any(String),
      refresh_token: expect.any(String),
    });
    // Opaque, not a JWT.
    expect(result.accessToken.split('.')).toHaveLength(1);
  });

  it('second connect for the same user and client finishes by itself', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const first = await oauthConnect(app, deps, { cookie });
    const second = await oauthConnect(app, deps, {
      cookie,
      clientId: first.clientId,
    });
    expect(second.prompted).toBe(false);
    expect(second.code).toEqual(expect.any(String));
    expect(second.accessToken).not.toBe(first.accessToken);

    // Approving again keeps one grant per client.
    const grants = await deps.db
      .select()
      .from(oidcPayloads)
      .where(eq(oidcPayloads.model, 'Grant'));
    expect(
      grants.filter(
        (g) => (g.payload as { clientId: string }).clientId === first.clientId,
      ),
    ).toHaveLength(1);
  });

  it('another user of the same client is asked again', async () => {
    const a = await signUpAndLogIn(app, deps);
    const b = await signUpAndLogIn(app, deps);
    const first = await oauthConnect(app, deps, { cookie: a.cookie });
    const second = await oauthConnect(app, deps, {
      cookie: b.cookie,
      clientId: first.clientId,
    });
    expect(second.prompted).toBe(true);
  });
});

describe('PKCE', () => {
  it('rejects /oidc/auth without a code_challenge', async () => {
    const clientId = await oauthRegister(app);
    const { location } = await oauthAuthorize(app, deps, {
      clientId,
      jar: new CookieJar(),
      challenge: null,
    });
    const url = new URL(location);
    expect(url.origin + url.pathname).toBe(OAUTH_REDIRECT_URI);
    expect(url.searchParams.get('error')).toBe('invalid_request');
  });

  it('rejects a wrong code_verifier', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const clientId = await oauthRegister(app);
    const { code } = await authorizeToCode(cookie, clientId);
    const res = await exchange(clientId, code, pkcePair().verifier);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
  });
});

describe('authorization codes', () => {
  it('are single use', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const clientId = await oauthRegister(app);
    const { code, verifier } = await authorizeToCode(cookie, clientId);
    expect((await exchange(clientId, code, verifier)).status).toBe(200);
    const again = await exchange(clientId, code, verifier);
    expect(again.status).toBe(400);
    expect(again.body.error).toBe('invalid_grant');
  });

  it('expire after 60 seconds', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const clientId = await oauthRegister(app);
    const { code, verifier } = await authorizeToCode(cookie, clientId);
    // The adapter reads expiry against the injected clock.
    const before = deps.clock.now();
    deps.clock.advance(61_000);
    try {
      const res = await exchange(clientId, code, verifier);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_grant');
    } finally {
      deps.clock.set(before);
    }
  });
});

describe('resource indicators', () => {
  it('reject another resource at /oidc/auth', async () => {
    const clientId = await oauthRegister(app);
    const { location } = await oauthAuthorize(app, deps, {
      clientId,
      jar: new CookieJar(),
      resource: 'https://other.example/mcp',
    });
    const url = new URL(location);
    expect(url.origin + url.pathname).toBe(OAUTH_REDIRECT_URI);
    expect(url.searchParams.get('error')).toBe('invalid_target');
  });
});

describe('refresh tokens', () => {
  it('rotate, and reusing an old one revokes the grant', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { clientId, accessToken, refreshToken } = await oauthConnect(
      app,
      deps,
      { cookie },
    );

    const refreshed = await oauthRefresh(app, { clientId, refreshToken });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body).toMatchObject({
      token_type: 'Bearer',
      expires_in: 3600,
    });
    const newest = String(refreshed.body.refresh_token);
    expect(newest).not.toBe(refreshToken);
    expect(refreshed.body.access_token).not.toBe(accessToken);

    const reuse = await oauthRefresh(app, { clientId, refreshToken });
    expect(reuse.status).toBe(400);
    expect(reuse.body.error).toBe('invalid_grant');

    const after = await oauthRefresh(app, { clientId, refreshToken: newest });
    expect(after.status).toBe(400);
    expect(after.body.error).toBe('invalid_grant');
  });

  it('keep the grant alive for 90 days from the last use', async () => {
    const start = deps.clock.now();
    // oidc-provider writes the grant's first `exp` from the real date, and `exp` never moves back:
    // start from the real date too, or this fails once it is 30 days past the test clock's start.
    deps.clock.set(new Date());
    onTestFinished(() => deps.clock.set(start));
    const { cookie } = await signUpAndLogIn(app, deps);
    const { clientId, refreshToken } = await oauthConnect(app, deps, {
      cookie,
    });
    // The grant behind this connection's refresh token.
    const rows = await deps.db
      .select()
      .from(oidcPayloads)
      .where(eq(oidcPayloads.model, 'RefreshToken'));
    const grantId = rows.find(
      (r) => (r.payload as { clientId: string }).clientId === clientId,
    )!.grantId!;
    const grantRow = async () => {
      const [row] = await deps.db
        .select()
        .from(oidcPayloads)
        .where(
          and(eq(oidcPayloads.model, 'Grant'), eq(oidcPayloads.id, grantId)),
        );
      return row!;
    };

    deps.clock.advance(30 * DAY_MS);
    expect((await oauthRefresh(app, { clientId, refreshToken })).status).toBe(
      200,
    );
    const expected = deps.clock.now().getTime() + 90 * DAY_MS;
    await vi.waitFor(async () => {
      const row = await grantRow();
      expect(Math.abs(row.expiresAt!.getTime() - expected)).toBeLessThan(
        5_000,
      );
      expect((row.payload as { exp: number }).exp).toBe(
        Math.floor(row.expiresAt!.getTime() / 1000),
      );
    });
  });
});

describe('calling /mcp with the access token', () => {
  it('whoami and tools/list work; after expiry the refreshed token works', async () => {
    const { cookie, userId, email } = await signUpAndLogIn(app, deps);
    const { clientId, accessToken, refreshToken } = await oauthConnect(
      app,
      deps,
      { cookie },
    );

    const whoami = await mcpCall(app, accessToken, 'whoami', {});
    expect(whoami.status).toBe(200);
    expect(whoami.error).toBeUndefined();
    expect(whoami.result.structuredContent).toMatchObject({
      userId: toApiId('usr', userId),
      email,
    });
    const listed = await mcpListTools(app, accessToken);
    expect(listed.status).toBe(200);
    expect(
      (listed.result.tools as { name: string }[]).map((t) => t.name),
    ).toContain('whoami');

    const before = deps.clock.now();
    deps.clock.advance(3601_000);
    try {
      const expired = await mcpCall(app, accessToken, 'whoami', {});
      expect(expired.status).toBe(401);
      expect(expired.error?.code).toBe('invalid_token');

      const refreshed = await oauthRefresh(app, { clientId, refreshToken });
      expect(refreshed.status).toBe(200);
      const again = await mcpCall(
        app,
        String(refreshed.body.access_token),
        'whoami',
        {},
      );
      expect(again.status).toBe(200);
      expect(again.result.structuredContent.userId).toBe(
        toApiId('usr', userId),
      );
    } finally {
      deps.clock.set(before);
    }
  });
});
