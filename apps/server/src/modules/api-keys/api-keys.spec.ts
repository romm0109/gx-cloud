import { apiKeys } from '@graph-execution-cloud/db';
import { fromApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { generateKey, hashKey } from './service.js';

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

const DAY = 24 * 3600 * 1000;
const list = (cookie: string) =>
  app.inject({ method: 'GET', url: '/api/v1/api-keys', headers: { cookie } });
const create = (cookie: string, payload: unknown) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/api-keys',
    headers: { cookie },
    payload: payload as object,
  });

describe('generateKey', () => {
  it('makes gx_ + 43 base62 characters, a 4-character prefix and the SHA-256 hash', () => {
    for (let i = 0; i < 50; i++) {
      const { key, prefix, hash } = generateKey();
      expect(key).toMatch(/^gx_[0-9A-Za-z]{43}$/);
      expect(prefix).toBe(key.slice(0, 7));
      expect(hash.equals(hashKey(key))).toBe(true);
      expect(hash).toHaveLength(32);
    }
  });
});

describe('API keys', () => {
  it('creates a key, stores only its hash and lists it without the key', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const res = await create(cookie, {
      name: '  MacBook – Claude Code ',
      expiresIn: 'never',
    });
    expect(res.statusCode).toBe(201);
    const { apiKey, key } = res.json();
    expect(key).toMatch(/^gx_[0-9A-Za-z]{43}$/);
    expect(apiKey).toEqual({
      id: expect.stringMatching(/^key_[0-9a-f]{32}$/),
      name: 'MacBook – Claude Code',
      prefix: key.slice(0, 7),
      createdAt: TEST_START_TIME.toISOString(),
      lastUsedAt: null,
      expiresAt: null,
      expired: false,
    });
    expect(apiKey.prefix).toMatch(/^gx_[0-9A-Za-z]{4}$/);

    const rows = await deps.db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.userId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.keyHash.equals(hashKey(key))).toBe(true);
    expect(JSON.stringify(rows[0])).not.toContain(key.slice(3));

    const listed = await list(cookie);
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(key.slice(3));
    expect(listed.json().items).toEqual([apiKey]);
  });

  it('lists newest first and only the user’s own keys', async () => {
    const a = await signUpAndLogIn(app, deps);
    const b = await signUpAndLogIn(app, deps);
    await createApiKey(app, a.cookie, { name: 'first', expiresIn: 'never' });
    deps.clock.advance(1000);
    await createApiKey(app, a.cookie, { name: 'second', expiresIn: 'never' });
    await createApiKey(app, b.cookie, { name: 'other', expiresIn: 'never' });
    const items = (await list(a.cookie)).json().items;
    expect(items.map((k: { name: string }) => k.name)).toEqual([
      'second',
      'first',
    ]);
  });

  it('refuses the 11th key with 409 api_key_limit', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    for (let i = 0; i < 10; i++)
      await createApiKey(app, cookie, { name: `k${i}`, expiresIn: 'never' });
    const res = await create(cookie, {
      name: 'one too many',
      expiresIn: 'never',
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: 'api_key_limit',
      message:
        'You can have at most 10 API keys. Revoke one you no longer use.',
    });
  });

  it('keeps the limit when keys are created at the same time', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const all = await Promise.all(
      Array.from({ length: 14 }, (_, i) =>
        create(cookie, { name: `k${i}`, expiresIn: 'never' }),
      ),
    );
    expect(all.filter((r) => r.statusCode === 201)).toHaveLength(10);
    expect(all.filter((r) => r.statusCode === 409)).toHaveLength(4);
  });

  it('sets the expiry: 30d, 90d and a date at the end of that day (UTC)', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const k30 = await createApiKey(app, cookie, {
      name: 'a',
      expiresIn: '30d',
    });
    expect(k30.apiKey.expiresAt).toBe(
      new Date(TEST_START_TIME.getTime() + 30 * DAY).toISOString(),
    );
    const k90 = await createApiKey(app, cookie, {
      name: 'b',
      expiresIn: '90d',
    });
    expect(k90.apiKey.expiresAt).toBe(
      new Date(TEST_START_TIME.getTime() + 90 * DAY).toISOString(),
    );
    const kd = await createApiKey(app, cookie, {
      name: 'c',
      expiresIn: { date: '2027-01-15' },
    });
    expect(kd.apiKey.expiresAt).toBe('2027-01-15T23:59:59.999Z');
  });

  it('refuses a date in the past with 400 invalid_expiry, and a bad body with 400 invalid_request', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const past = await create(cookie, {
      name: 'x',
      expiresIn: { date: '2026-11-18' },
    });
    expect(past.statusCode).toBe(400);
    expect(past.json().error).toEqual({
      code: 'invalid_expiry',
      message: 'Pick an expiry date in the future.',
    });
    const bad = await create(cookie, { name: '   ', expiresIn: 'never' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('invalid_request');
    const badExpiry = await create(cookie, { name: 'x', expiresIn: '7d' });
    expect(badExpiry.statusCode).toBe(400);
  });

  it('revokes a key: 204, gone from the list, and MCP refuses it', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { key, apiKey } = await createApiKey(app, cookie);
    expect((await mcpCall(app, key, 'whoami')).status).toBe(200);
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/api-keys/${apiKey.id}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(204);
    expect((await list(cookie)).json().items).toEqual([]);
    const after = await mcpCall(app, key, 'whoami');
    expect(after.status).toBe(401);
    expect(after.error?.code).toBe('invalid_api_key');
  });

  it('answers 404 for another user’s key or a malformed id', async () => {
    const a = await signUpAndLogIn(app, deps);
    const b = await signUpAndLogIn(app, deps);
    const { apiKey } = await createApiKey(app, a.cookie);
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/api-keys/${apiKey.id}`,
      headers: { cookie: b.cookie },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('api_key_not_found');
    const [row] = await deps.db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.id, fromApiId('key', apiKey.id)));
    expect(row).toBeDefined();
    const bad = await app.inject({
      method: 'DELETE',
      url: '/api/v1/api-keys/nope',
      headers: { cookie: a.cookie },
    });
    expect(bad.statusCode).toBe(404);
  });

  it('keeps an expired key in the list marked expired', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    await createApiKey(app, cookie, {
      name: 'short',
      expiresIn: { date: '2026-11-20' },
    });
    deps.clock.advance(2 * DAY);
    const [item] = (await list(cookie)).json().items;
    expect(item).toMatchObject({
      name: 'short',
      expired: true,
      expiresAt: '2026-11-20T23:59:59.999Z',
    });
  });

  it('requires a session', async () => {
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/api-keys' })).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/api-keys',
          payload: {},
        })
      ).statusCode,
    ).toBe(401);
  });
});
