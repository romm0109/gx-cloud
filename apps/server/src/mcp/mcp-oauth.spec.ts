import { apiKeys, oidcPayloads, users } from '@graph-execution-cloud/db';
import { fromApiId, toApiId } from '@graph-execution-cloud/shared';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  mcpListTools,
  oauthConnect,
  oauthRefresh,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../test/helpers.js';
import { buildApp } from '../app.js';
import { logOutEverywhere } from '../modules/auth/service.js';

/** `POST /mcp` with OAuth access tokens from the provider at `/oidc` (PRD "`/mcp` authentication"). */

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

const INVALID_TOKEN_MESSAGE =
  'This connection expired or was disconnected. Reconnect gx in your app.';
const RESOURCE_METADATA =
  'Bearer resource_metadata="http://api.test/.well-known/oauth-protected-resource"';

/** A raw `tools/call` so the test can read the response headers. */
const rawCall = (token: string | null, tool = 'whoami') =>
  app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    payload: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: tool, arguments: {} },
    },
  });

async function expectInvalidToken(token: string) {
  const res = await rawCall(token);
  expect(res.statusCode).toBe(401);
  expect(res.json()).toEqual({
    error: { code: 'invalid_token', message: INVALID_TOKEN_MESSAGE },
  });
  expect(res.headers['www-authenticate']).toBe(
    `${RESOURCE_METADATA}, error="invalid_token"`,
  );
}

async function connect() {
  const login = await signUpAndLogIn(app, deps);
  const conn = await oauthConnect(app, deps, { cookie: login.cookie });
  // Opaque tokens are stored under their own value.
  const [row] = await deps.db
    .select()
    .from(oidcPayloads)
    .where(
      and(
        eq(oidcPayloads.model, 'AccessToken'),
        eq(oidcPayloads.id, conn.accessToken),
      ),
    );
  return { ...login, ...conn, grantId: row!.grantId! };
}

const grantLastUsed = async (grantId: string) => {
  const [row] = await deps.db
    .select()
    .from(oidcPayloads)
    .where(and(eq(oidcPayloads.model, 'Grant'), eq(oidcPayloads.id, grantId)));
  return row!.lastUsedAt?.toISOString() ?? null;
};

describe('POST /mcp with an OAuth access token', () => {
  it('whoami returns the account', async () => {
    const { accessToken, userId, email } = await connect();
    const res = await mcpCall(app, accessToken, 'whoami', {});
    expect(res.status).toBe(200);
    expect(res.error).toBeUndefined();
    expect(res.result.structuredContent).toMatchObject({
      userId: toApiId('usr', userId),
      email,
    });
  });

  it('tools/list works', async () => {
    const { accessToken } = await connect();
    const listed = await mcpListTools(app, accessToken);
    expect(listed.status).toBe(200);
    expect(
      (listed.result.tools as { name: string }[]).map((t) => t.name),
    ).toContain('whoami');
  });

  it('rejects a garbage token', async () => {
    const res = await mcpCall(app, 'not-a-token', 'whoami', {});
    expect(res.status).toBe(401);
    expect(res.error?.code).toBe('invalid_token');
    await expectInvalidToken('not-a-token');
  });

  it('without a bearer answers invalid_api_key and no error= part', async () => {
    const res = await rawCall(null);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('invalid_api_key');
    expect(res.headers['www-authenticate']).toBe(RESOURCE_METADATA);
  });

  it('rejects an expired token; the refreshed one works', async () => {
    const { accessToken, refreshToken, clientId } = await connect();
    deps.clock.advance(3601_000);
    await expectInvalidToken(accessToken);
    const refreshed = await oauthRefresh(app, { clientId, refreshToken });
    expect(refreshed.status).toBe(200);
    const res = await mcpCall(
      app,
      String(refreshed.body.access_token),
      'whoami',
      {},
    );
    expect(res.status).toBe(200);
    expect(res.error).toBeUndefined();
  });

  it('rejects a token issued before log out everywhere', async () => {
    const { accessToken, userId } = await connect();
    expect((await mcpCall(app, accessToken, 'whoami', {})).status).toBe(200);
    deps.clock.advance(1_000);
    await logOutEverywhere(deps, userId);
    await expectInvalidToken(accessToken);
  });

  it('log out everywhere cuts the connection off: refresh fails and the app must be approved again', async () => {
    const login = await signUpAndLogIn(app, deps);
    const first = await oauthConnect(app, deps, { cookie: login.cookie });
    await logOutEverywhere(deps, login.userId);

    await expectInvalidToken(first.accessToken);
    const refreshed = await oauthRefresh(app, first);
    expect(refreshed.status).toBe(400);
    expect(refreshed.body.error).toBe('invalid_grant');
    const left = await deps.db
      .select({ model: oidcPayloads.model })
      .from(oidcPayloads)
      .where(eq(oidcPayloads.userId, login.userId));
    expect(left).toEqual([]);

    // The gx session (same second as the log out, so it still counts on the test clock) no
    // longer has a grant to reuse: the same client is asked to Allow again.
    const again = await oauthConnect(app, deps, {
      cookie: login.cookie,
      clientId: first.clientId,
    });
    expect(again.prompted).toBe(true);
  });

  it('answers 403 for a suspended user', async () => {
    const { accessToken, userId } = await connect();
    await deps.db
      .update(users)
      .set({ suspendedAt: deps.clock.now() })
      .where(eq(users.id, userId));
    const res = await mcpCall(app, accessToken, 'whoami', {});
    expect(res.status).toBe(403);
    expect(res.error?.code).toBe('account_suspended');
  });

  it('rejects a token whose grant was deleted', async () => {
    const { accessToken, grantId } = await connect();
    const grant = await app.oidc.Grant.find(grantId);
    await grant!.destroy();
    await expectInvalidToken(accessToken);
  });

  it('rejects a token for another audience', async () => {
    const { userId, clientId, grantId } = await connect();
    const client = await app.oidc.Client.find(clientId);
    const forged = await new app.oidc.AccessToken({
      accountId: userId,
      client: client!,
      grantId,
      gty: 'authorization_code',
      aud: 'https://other.example',
      scope: 'mcp',
    }).save();
    await expectInvalidToken(forged);
  });

  it('rejects a token without the mcp scope', async () => {
    const { userId, clientId, grantId } = await connect();
    const client = await app.oidc.Client.find(clientId);
    const forged = await new app.oidc.AccessToken({
      accountId: userId,
      client: client!,
      grantId,
      gty: 'authorization_code',
      aud: 'http://api.test/mcp',
      scope: 'openid',
    }).save();
    await expectInvalidToken(forged);
  });

  it("updates the grant's last_used_at at most once a minute", async () => {
    const { accessToken, grantId } = await connect();
    expect(await grantLastUsed(grantId)).toBeNull();

    await mcpCall(app, accessToken, 'whoami', {});
    expect(await grantLastUsed(grantId)).toBe(TEST_START_TIME.toISOString());

    deps.clock.advance(30_000);
    await mcpCall(app, accessToken, 'whoami', {});
    expect(await grantLastUsed(grantId)).toBe(TEST_START_TIME.toISOString());

    deps.clock.advance(31_000);
    await mcpCall(app, accessToken, 'whoami', {});
    expect(await grantLastUsed(grantId)).toBe(
      new Date(TEST_START_TIME.getTime() + 61_000).toISOString(),
    );
  });

  it('API keys keep working, with their own last_used_at', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const { key, apiKey } = await createApiKey(app, cookie);
    const res = await mcpCall(app, key, 'whoami', {});
    expect(res.status).toBe(200);
    expect(res.result.structuredContent.userId).toBe(toApiId('usr', userId));
    const [row] = await deps.db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.id, fromApiId('key', apiKey.id)));
    expect(row!.lastUsedAt?.toISOString()).toBe(TEST_START_TIME.toISOString());
  });
});
