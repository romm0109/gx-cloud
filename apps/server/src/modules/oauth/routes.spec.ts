import { oidcPayloads } from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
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

let ipCounter = 0;
const nextIp = () => `10.251.0.${++ipCounter}`;

const register = (body: object, remoteAddress = nextIp()) =>
  app.inject({
    method: 'POST',
    url: '/oidc/reg',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify(body),
    remoteAddress,
  });

const claude = {
  client_name: 'Claude',
  redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
  token_endpoint_auth_method: 'none',
};

describe('POST /mcp without a token', () => {
  it('points at the protected resource metadata', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toBe(
      'Bearer resource_metadata="http://api.test/.well-known/oauth-protected-resource"',
    );
    expect(res.json().error.code).toBe('invalid_api_key');
  });
});

describe('discovery', () => {
  it.each([
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
  ])('GET %s describes the MCP resource', async (url) => {
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      resource: 'http://api.test/mcp',
      authorization_servers: ['http://api.test/oidc'],
      scopes_supported: ['mcp'],
      bearer_methods_supported: ['header'],
      resource_name: 'gx Cloud',
    });
  });

  it.each([
    '/.well-known/oauth-authorization-server/oidc',
    '/.well-known/oauth-authorization-server',
    '/oidc/.well-known/openid-configuration',
  ])('GET %s returns the authorization server metadata', async (url) => {
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      issuer: 'http://api.test/oidc',
      authorization_endpoint: 'http://api.test/oidc/auth',
      token_endpoint: 'http://api.test/oidc/token',
      registration_endpoint: 'http://api.test/oidc/reg',
      code_challenge_methods_supported: ['S256'],
    });
    expect(body.scopes_supported).toEqual(
      expect.arrayContaining(['openid', 'offline_access', 'mcp']),
    );
  });
});

describe('POST /oidc/reg', () => {
  it('registers a public client and stores it', async () => {
    const res = await register(claude);
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({
      client_id: expect.any(String),
      client_name: 'Claude',
      redirect_uris: claude.redirect_uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
    expect(body).not.toHaveProperty('client_secret');

    const [row] = await deps.db
      .select()
      .from(oidcPayloads)
      .where(
        and(
          eq(oidcPayloads.model, 'Client'),
          eq(oidcPayloads.id, body.client_id),
        ),
      );
    expect(row).toBeDefined();
  });

  it.each([
    ['http://localhost:33418/callback'],
    ['http://127.0.0.1:5000/cb'],
    ['http://[::1]:8080/cb'],
  ])('accepts the loopback redirect %s', async (uri) => {
    const res = await register({ ...claude, redirect_uris: [uri] });
    expect(res.statusCode).toBe(201);
  });

  it.each([
    [['http://evil.example/cb']],
    [['https://ok.example/cb', 'http://evil.example/cb']],
    [['myapp://callback']],
  ])('rejects the redirects %j', async (uris) => {
    const res = await register({ ...claude, redirect_uris: uris });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: 'invalid_redirect_uri',
      error_description: 'Redirect URIs must use https, or http on localhost.',
    });
  });

  it('allows 30 registrations per IP per hour', async () => {
    const ip = '10.252.0.1';
    for (let i = 0; i < 30; i++) {
      const res = await register(claude, ip);
      expect(res.statusCode, `request ${i + 1}`).toBe(201);
    }
    const res = await register(claude, ip);
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('rate_limited');
    // Another address isn't affected.
    expect((await register(claude)).statusCode).toBe(201);
  });
});

describe('the mount', () => {
  it('rejects an authorization request without PKCE', async () => {
    const client = (await register(claude)).json();
    const res = await app.inject({
      method: 'GET',
      url: `/oidc/auth?${new URLSearchParams({
        client_id: client.client_id,
        response_type: 'code',
        redirect_uri: claude.redirect_uris[0]!,
        scope: 'mcp',
        state: 's1',
      })}`,
    });
    expect(res.statusCode).toBe(303);
    const location = new URL(res.headers.location as string);
    expect(location.origin + location.pathname).toBe(claude.redirect_uris[0]);
    expect(location.searchParams.get('error')).toBe('invalid_request');
    expect(location.searchParams.get('state')).toBe('s1');
  });

  it('applies the token endpoint rate limit', async () => {
    const ip = '10.252.0.2';
    const token = () =>
      app.inject({
        method: 'POST',
        url: '/oidc/token',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'grant_type=authorization_code&code=nope&client_id=nope',
        remoteAddress: ip,
      });
    const first = await token();
    // The library reads the form body itself.
    expect(first.statusCode).toBe(401);
    expect(first.json().error).toBe('invalid_client');
    for (let i = 1; i < 120; i++) await token();
    const res = await token();
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('rate_limited');
  });

  it('keeps JSON body parsing for /api routes', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/api-keys',
      headers: { cookie },
      payload: { name: 'laptop', expiresIn: 'never' },
    });
    expect(res.statusCode).toBe(201);
  });
});
