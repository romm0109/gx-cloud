import { Writable } from 'node:stream';
import { agentCredentials } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { vi } from 'vitest';
import {
  createTestDeps,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { LOG_REDACT_PATHS } from '../../lib/logger.js';
import {
  defaultAccessMode,
  getAnthropicApiKey,
  getOpenAIApiKey,
  markAnthropicKeyInvalid,
  markOpenAIKeyInvalid,
} from './service.js';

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
afterEach(() => vi.restoreAllMocks());

const VALID_KEY = 'sk-ant-valid-api03-AbCdEfGhIjKlMnOp_a9F2';
let n = 0;
const uniqueValidKey = () =>
  `sk-ant-valid-api03-${String(++n).padStart(4, '0')}xxxxxxxxxxxxQz${n}`;

const put = (target: FastifyInstance, cookie: string, apiKey: unknown) =>
  target.inject({
    method: 'PUT',
    url: '/api/v1/credentials/anthropic',
    headers: { cookie },
    payload: { apiKey },
  });
const get = (cookie: string) =>
  app.inject({
    method: 'GET',
    url: '/api/v1/credentials',
    headers: { cookie },
  });
const del = (cookie: string) =>
  app.inject({
    method: 'DELETE',
    url: '/api/v1/credentials/anthropic',
    headers: { cookie },
  });

const rowsFor = (userId: string) =>
  deps.db
    .select()
    .from(agentCredentials)
    .where(eq(agentCredentials.userId, userId));

describe('PUT /api/v1/credentials/anthropic', () => {
  it('checks the key, stores it encrypted and only ever returns the hint', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const res = await put(app, cookie, `  ${VALID_KEY}  `);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      hint: 'sk-ant-…a9F2',
      status: 'valid',
      addedAt: TEST_START_TIME.toISOString(),
      updatedAt: TEST_START_TIME.toISOString(),
    });
    expect(res.body).not.toContain(VALID_KEY);

    const rows = await rowsFor(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: 'anthropic',
      kind: 'api_key',
      encryptionKeyVersion: 1,
      status: 'valid',
    });
    expect(rows[0]!.ciphertext.toString('utf8')).not.toContain(VALID_KEY);
    expect(rows[0]!.ciphertext.toString('latin1')).not.toContain('sk-ant');
    expect(JSON.parse(deps.crypto.decrypt(rows[0]!.ciphertext, 1))).toEqual({
      api_key: VALID_KEY,
    });

    const list = await get(cookie);
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({
      anthropic: {
        hint: 'sk-ant-…a9F2',
        status: 'valid',
        addedAt: TEST_START_TIME.toISOString(),
        updatedAt: TEST_START_TIME.toISOString(),
      },
      openai: null,
      defaultAccessMode: { claude: 'api_key', codex: 'subscription' },
    });
    expect(list.body).not.toContain(VALID_KEY);
  });

  it.each([
    [
      'a key failing the format',
      'not-a-key',
      400,
      'invalid_anthropic_key_format',
    ],
    ['a short key', 'sk-ant-short', 400, 'invalid_anthropic_key_format'],
    ['a missing key', undefined, 400, 'invalid_anthropic_key_format'],
    [
      'a key Anthropic rejects',
      'sk-ant-api03-RejectedKey0123456789',
      400,
      'anthropic_key_rejected',
    ],
  ])('refuses %s and stores nothing', async (_name, apiKey, status, code) => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const res = await put(app, cookie, apiKey);
    expect(res.statusCode).toBe(status);
    expect(res.json().error.code).toBe(code);
    if (typeof apiKey === 'string') expect(res.body).not.toContain(apiKey);
    expect(await rowsFor(userId)).toHaveLength(0);
  });

  it('gives 502 anthropic_unavailable when Anthropic can’t be reached, and stores nothing', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    vi.spyOn(deps.anthropic, 'checkKey').mockRejectedValueOnce(
      new Error('connect ECONNREFUSED'),
    );
    const res = await put(app, cookie, VALID_KEY);
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toEqual({
      code: 'anthropic_unavailable',
      message:
        'We couldn’t reach Anthropic to check the key. Try again in a minute.',
    });
    expect(await rowsFor(userId)).toHaveLength(0);
  });

  it('replacing overwrites the same row', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await put(app, cookie, uniqueValidKey());
    const [first] = await rowsFor(userId);
    deps.clock.advance(60_000);
    const second = uniqueValidKey();
    const res = await put(app, cookie, second);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      hint: `sk-ant-…${second.slice(-4)}`,
      addedAt: TEST_START_TIME.toISOString(),
      updatedAt: new Date(TEST_START_TIME.getTime() + 60_000).toISOString(),
    });
    const rows = await rowsFor(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(first!.id);
    expect(await getAnthropicApiKey(deps.db, userId, deps.crypto)).toBe(second);
  });

  it('takes a key of any format when the server has its own AI model', async () => {
    const own = await buildApp({
      ...deps,
      config: { ...deps.config, AI_MODEL: 'local-model' },
    });
    await own.ready();
    try {
      const { cookie } = await signUpAndLogIn(app, deps);
      const check = vi
        .spyOn(deps.anthropic, 'checkKey')
        .mockResolvedValue('valid');
      const res = await put(own, cookie, 'team-key-1234');
      check.mockRestore();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ hint: '…1234', status: 'valid' });
      expect(
        (await put(own, cookie, 'two words')).statusCode,
      ).toBeGreaterThanOrEqual(400);
    } finally {
      await own.close();
    }
  });

  it('needs a session', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/credentials/anthropic',
      payload: { apiKey: VALID_KEY },
    });
    expect(res.statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/credentials' }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: '/api/v1/credentials/anthropic',
        })
      ).statusCode,
    ).toBe(401);
  });
});

describe('GET /api/v1/credentials', () => {
  it('without a key: no credential, subscription', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    expect((await get(cookie)).json()).toEqual({
      anthropic: null,
      openai: null,
      defaultAccessMode: { claude: 'subscription', codex: 'subscription' },
    });
    expect(await defaultAccessMode(deps.db, userId)).toBe('subscription');
    expect(await getAnthropicApiKey(deps.db, userId, deps.crypto)).toBeNull();
  });
});

describe('service functions', () => {
  it('getAnthropicApiKey returns the key until it is marked invalid', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const key = uniqueValidKey();
    await put(app, cookie, key);
    expect(await defaultAccessMode(deps.db, userId, 'anthropic')).toBe(
      'api_key',
    );
    expect(await getAnthropicApiKey(deps.db, userId, deps.crypto)).toBe(key);

    await markAnthropicKeyInvalid(deps.db, userId);
    expect(await getAnthropicApiKey(deps.db, userId, deps.crypto)).toBeNull();
    expect(await defaultAccessMode(deps.db, userId)).toBe('subscription');
    const res = (await get(cookie)).json();
    expect(res.anthropic.status).toBe('invalid');
    expect(res.defaultAccessMode).toEqual({
      claude: 'subscription',
      codex: 'subscription',
    });

    // Replacing makes it valid again.
    await put(app, cookie, key);
    expect(await defaultAccessMode(deps.db, userId)).toBe('api_key');
  });

  it('only touches the user’s own row', async () => {
    const a = await signUpAndLogIn(app, deps);
    const b = await signUpAndLogIn(app, deps);
    await put(app, a.cookie, uniqueValidKey());
    await put(app, b.cookie, uniqueValidKey());
    await markAnthropicKeyInvalid(deps.db, a.userId);
    expect(await defaultAccessMode(deps.db, b.userId)).toBe('api_key');
    await del(a.cookie);
    expect(await rowsFor(b.userId)).toHaveLength(1);
  });
});

const OPENAI_KEY = 'sk-valid-proj-AbCdEfGhIjKlMnOp_9F2z';
let m = 0;
const uniqueOpenAIKey = () =>
  `sk-valid-proj-${String(++m).padStart(4, '0')}xxxxxxxxxxxxQz${m}`;
const putOpenAI = (target: FastifyInstance, cookie: string, apiKey: unknown) =>
  target.inject({
    method: 'PUT',
    url: '/api/v1/credentials/openai',
    headers: { cookie },
    payload: { apiKey },
  });
const delOpenAI = (cookie: string) =>
  app.inject({
    method: 'DELETE',
    url: '/api/v1/credentials/openai',
    headers: { cookie },
  });

describe('PUT /api/v1/credentials/openai', () => {
  afterEach(() => deps.fakes.openai.failWith(null));

  it('checks the key with OpenAI, stores it encrypted and only ever returns the hint', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const res = await putOpenAI(app, cookie, `  ${OPENAI_KEY}  `);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      hint: 'sk-…9F2z',
      status: 'valid',
      addedAt: TEST_START_TIME.toISOString(),
      updatedAt: TEST_START_TIME.toISOString(),
    });
    expect(res.body).not.toContain(OPENAI_KEY);
    expect(deps.fakes.openai.requests.at(-1)).toEqual({
      path: '/v1/models',
      apiKey: OPENAI_KEY,
    });

    const rows = await rowsFor(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: 'openai',
      kind: 'api_key',
      encryptionKeyVersion: 1,
      status: 'valid',
    });
    expect(rows[0]!.ciphertext.toString('latin1')).not.toContain(OPENAI_KEY);
    expect(await getOpenAIApiKey(deps.db, userId, deps.crypto)).toBe(
      OPENAI_KEY,
    );
    // The Anthropic key is a different one.
    expect(await getAnthropicApiKey(deps.db, userId, deps.crypto)).toBeNull();

    const list = await get(cookie);
    expect(list.json()).toEqual({
      anthropic: null,
      openai: {
        hint: 'sk-…9F2z',
        status: 'valid',
        addedAt: TEST_START_TIME.toISOString(),
        updatedAt: TEST_START_TIME.toISOString(),
      },
      defaultAccessMode: { claude: 'subscription', codex: 'api_key' },
    });
    expect(list.body).not.toContain(OPENAI_KEY);
  });

  it('refuses a key OpenAI rejects with 400 invalid_key, and stores nothing', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const rejected = 'sk-proj-RejectedKey0123456789abcdef';
    const res = await putOpenAI(app, cookie, rejected);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toEqual({
      code: 'invalid_key',
      message: 'OpenAI didn’t accept this key.',
    });
    expect(res.body).not.toContain(rejected);
    expect(await rowsFor(userId)).toHaveLength(0);
  });

  it.each([
    ['a key failing the format', 'not-a-key'],
    ['an Anthropic key', 'sk-ant-valid-api03-AbCdEfGhIjKlMnOp_a9F2'],
    ['a short key', 'sk-valid'],
    ['a missing key', undefined],
  ])('refuses %s without calling OpenAI', async (_name, apiKey) => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const calls = deps.fakes.openai.requests.length;
    const res = await putOpenAI(app, cookie, apiKey);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_openai_key_format');
    if (typeof apiKey === 'string') expect(res.body).not.toContain(apiKey);
    expect(deps.fakes.openai.requests.length).toBe(calls);
    expect(await rowsFor(userId)).toHaveLength(0);
  });

  it('gives 502 provider_unreachable when OpenAI answers 500, and stores nothing', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    deps.fakes.openai.failWith(500);
    const res = await putOpenAI(app, cookie, OPENAI_KEY);
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('provider_unreachable');
    expect(res.body).not.toContain(OPENAI_KEY);
    expect(await rowsFor(userId)).toHaveLength(0);
  });

  it('gives 502 provider_unreachable when the client fails some other way', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    vi.spyOn(deps.openai, 'checkKey').mockRejectedValueOnce(
      new Error(`bad request for ${OPENAI_KEY}`),
    );
    const res = await putOpenAI(app, cookie, OPENAI_KEY);
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('provider_unreachable');
    expect(res.body).not.toContain(OPENAI_KEY);
  });

  it('replacing overwrites the same row; the Anthropic key stays', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await put(app, cookie, uniqueValidKey());
    await putOpenAI(app, cookie, uniqueOpenAIKey());
    const first = (await rowsFor(userId)).find((r) => r.provider === 'openai');
    deps.clock.advance(60_000);
    const second = uniqueOpenAIKey();
    const res = await putOpenAI(app, cookie, second);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      hint: `sk-…${second.slice(-4)}`,
      addedAt: TEST_START_TIME.toISOString(),
      updatedAt: new Date(TEST_START_TIME.getTime() + 60_000).toISOString(),
    });
    const rows = await rowsFor(userId);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.provider === 'openai')!.id).toBe(first!.id);
    expect(await getOpenAIApiKey(deps.db, userId, deps.crypto)).toBe(second);
    expect((await get(cookie)).json().defaultAccessMode).toEqual({
      claude: 'api_key',
      codex: 'api_key',
    });
  });

  it('defaultAccessMode.codex follows the key: an invalid key gives subscription', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await putOpenAI(app, cookie, uniqueOpenAIKey());
    expect(await defaultAccessMode(deps.db, userId, 'openai')).toBe('api_key');
    await markOpenAIKeyInvalid(deps.db, userId);
    expect(await getOpenAIApiKey(deps.db, userId, deps.crypto)).toBeNull();
    const res = (await get(cookie)).json();
    expect(res.openai.status).toBe('invalid');
    expect(res.defaultAccessMode.codex).toBe('subscription');
  });

  it('needs a session', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/credentials/openai',
      payload: { apiKey: OPENAI_KEY },
    });
    expect(res.statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: '/api/v1/credentials/openai',
        })
      ).statusCode,
    ).toBe(401);
  });
});

describe('DELETE /api/v1/credentials/openai', () => {
  it('deletes the OpenAI key only; Codex runs sign in', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await put(app, cookie, uniqueValidKey());
    await putOpenAI(app, cookie, uniqueOpenAIKey());
    const res = await delOpenAI(cookie);
    expect(res.statusCode).toBe(204);
    const rows = await rowsFor(userId);
    expect(rows.map((r) => r.provider)).toEqual(['anthropic']);
    expect((await get(cookie)).json()).toMatchObject({
      openai: null,
      defaultAccessMode: { claude: 'api_key', codex: 'subscription' },
    });
    expect((await delOpenAI(cookie)).statusCode).toBe(204);
  });
});

describe('DELETE /api/v1/credentials/anthropic', () => {
  it('deletes the key; runs use the subscription', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await put(app, cookie, uniqueValidKey());
    const res = await del(cookie);
    expect(res.statusCode).toBe(204);
    expect(await rowsFor(userId)).toHaveLength(0);
    expect(await defaultAccessMode(deps.db, userId)).toBe('subscription');
    expect((await get(cookie)).json()).toEqual({
      anthropic: null,
      openai: null,
      defaultAccessMode: { claude: 'subscription', codex: 'subscription' },
    });
  });

  it('gives 204 when there is no key', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    expect((await del(cookie)).statusCode).toBe(204);
  });
});

describe('logging', () => {
  function capturingLogger() {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(String(chunk));
        cb();
      },
    });
    const logger = pino(
      {
        level: 'trace',
        redact: { paths: LOG_REDACT_PATHS, censor: '[redacted]' },
      },
      stream,
    );
    return {
      logger: logger as unknown as FastifyBaseLogger,
      output: () => lines.join(''),
    };
  }

  it('never writes the key to the logs while saving it, or when it is rejected', async () => {
    const { logger, output } = capturingLogger();
    // NODE_ENV development turns request logging on.
    const logged = await createTestDeps({
      logger,
      config: { LOG_LEVEL: 'trace', NODE_ENV: 'development' },
    });
    const loggedApp = await buildApp(logged);
    // As if some code logged the parsed body: redaction must still hide the key.
    loggedApp.addHook('preHandler', async (req) => {
      req.log.debug({ body: req.body }, 'request body');
    });
    try {
      await loggedApp.ready();
      const { cookie } = await signUpAndLogIn(loggedApp, logged);
      const ok = await put(loggedApp, cookie, VALID_KEY);
      expect(ok.statusCode).toBe(200);
      const rejected = 'sk-ant-api03-RejectedKey0123456789';
      expect((await put(loggedApp, cookie, rejected)).statusCode).toBe(400);
      vi.spyOn(logged.anthropic, 'checkKey').mockRejectedValueOnce(
        new Error(`bad request for ${VALID_KEY}`),
      );
      expect((await put(loggedApp, cookie, VALID_KEY)).statusCode).toBe(502);

      expect(output()).toContain('/api/v1/credentials/anthropic');
      expect(output()).toContain('[redacted]');
      expect(output()).not.toContain(VALID_KEY);
      expect(output()).not.toContain(rejected);
    } finally {
      await loggedApp.close();
      await logged.close();
    }
  });

  it('redacts a logged request body holding the key', () => {
    const { logger, output } = capturingLogger();
    logger.info(
      { req: { body: { apiKey: VALID_KEY } }, body: { apiKey: VALID_KEY } },
      'request',
    );
    logger.info(
      { apiKey: VALID_KEY, payload: { api_key: VALID_KEY } },
      'other',
    );
    expect(output()).toContain('[redacted]');
    expect(output()).not.toContain(VALID_KEY);
  });
});
