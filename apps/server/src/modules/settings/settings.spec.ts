import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { getRunDefaults } from './service.js';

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

const get = (cookie?: string) =>
  app.inject({
    method: 'GET',
    url: '/api/v1/settings',
    headers: cookie ? { cookie } : {},
  });
const patch = (cookie: string | undefined, payload: unknown) =>
  app.inject({
    method: 'PATCH',
    url: '/api/v1/settings',
    headers: cookie ? { cookie } : {},
    payload: payload as Record<string, unknown>,
  });

describe('/api/v1/settings', () => {
  it('gives a new user the defaults', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await get(cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      defaultProvider: 'claude',
      models: {
        claude: { strong: 'claude-opus-5-5', light: 'claude-sonnet-5-5' },
        codex: { strong: 'gpt-6.2-sol', light: 'gpt-6-luna' },
      },
      defaultAutonomy: 'ask',
      defaultTaskApproval: false,
      slicePrs: true,
      prSize: 'bigger',
      timezone: null,
      features: { slack: false, codex: false },
    });
  });

  it('changes only the fields sent, and getRunDefaults returns them', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const res = await patch(cookie, {
      defaultAutonomy: 'decide',
      defaultTaskApproval: true,
    });
    expect(res.statusCode).toBe(200);
    const expected = {
      defaultProvider: 'claude',
      models: {
        claude: { strong: 'claude-opus-5-5', light: 'claude-sonnet-5-5' },
        codex: { strong: 'gpt-6.2-sol', light: 'gpt-6-luna' },
      },
      defaultAutonomy: 'decide',
      defaultTaskApproval: true,
      slicePrs: true,
      prSize: 'bigger',
      timezone: null,
      features: { slack: false, codex: false },
    };
    expect(res.json()).toEqual(expected);
    expect((await get(cookie)).json()).toEqual(expected);
    expect(await getRunDefaults(deps.db, userId)).toEqual({
      autonomy: 'decide',
      taskApproval: true,
      slicePrs: true,
      prSize: 'bigger',
    });
  });

  it('saves slicePrs sent alone', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const res = await patch(cookie, { slicePrs: false });
    expect(res.statusCode).toBe(200);
    expect(res.json().slicePrs).toBe(false);
    expect((await get(cookie)).json()).toMatchObject({
      slicePrs: false,
      prSize: 'bigger',
    });
    expect(await getRunDefaults(deps.db, userId)).toMatchObject({
      slicePrs: false,
      prSize: 'bigger',
    });
  });

  it('does not refuse slicePrs alone as an empty body', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await patch(cookie, { slicePrs: false });
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.json())).not.toContain('Send at least one setting.');
  });

  it('saves a PR size and returns it', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await patch(cookie, { prSize: 'smaller' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ slicePrs: true, prSize: 'smaller' });
    expect((await get(cookie)).json().prSize).toBe('smaller');
  });

  it('rejects an unknown PR size and changes nothing', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await patch(cookie, { prSize: 'medium' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_request');
    expect((await get(cookie)).json()).toMatchObject({
      slicePrs: true,
      prSize: 'bigger',
    });
  });

  it('saves a listed model and changes only the model sent', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await patch(cookie, { models: { codex: { light: 'gpt-6.2-sol' } } });
    expect(res.statusCode).toBe(200);
    const models = {
      claude: { strong: 'claude-opus-5-5', light: 'claude-sonnet-5-5' },
      codex: { strong: 'gpt-6.2-sol', light: 'gpt-6.2-sol' },
    };
    expect(res.json().models).toEqual(models);
    expect((await get(cookie)).json().models).toEqual(models);

    const claude = await patch(cookie, {
      models: { claude: { strong: 'claude-fable-5-2', light: 'claude-haiku-5-5' } },
    });
    expect(claude.statusCode).toBe(200);
    expect(claude.json().models).toEqual({
      claude: { strong: 'claude-fable-5-2', light: 'claude-haiku-5-5' },
      codex: models.codex,
    });
  });

  it('rejects a model of another provider or an unknown one', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await patch(cookie, { models: { codex: { light: 'claude-opus-5-5' } } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: 'invalid_model',
      message: "claude-opus-5-5 isn't a Codex model.",
    });
    const unknown = await patch(cookie, { models: { claude: { strong: 'gpt-9' } } });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error).toMatchObject({
      code: 'invalid_model',
      message: "gpt-9 isn't a Claude model.",
    });
    // Nothing was saved, not even a valid model sent with the bad one.
    const mixed = await patch(cookie, {
      models: { claude: { strong: 'claude-haiku-5-5' }, codex: { strong: 'nope' } },
    });
    expect(mixed.statusCode).toBe(400);
    expect((await get(cookie)).json().models.claude.strong).toBe('claude-opus-5-5');
  });

  it('refuses Codex as the default provider while FEATURE_CODEX is off', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await patch(cookie, { defaultProvider: 'codex' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: 'provider_unavailable',
      message: "Codex isn't available yet.",
    });
    expect((await get(cookie)).json().defaultProvider).toBe('claude');
    expect((await patch(cookie, { defaultProvider: 'claude' })).statusCode).toBe(200);
    expect((await patch(cookie, { defaultProvider: 'gemini' })).statusCode).toBe(400);
  });

  it('rejects an unknown autonomy level', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await patch(cookie, { defaultAutonomy: 'yolo' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_request');
  });

  it('rejects an unknown timezone and saves a known one', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const bad = await patch(cookie, { timezone: 'Mars/Olympus' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('invalid_timezone');
    expect((await get(cookie)).json().timezone).toBeNull();

    const ok = await patch(cookie, { timezone: 'Europe/Berlin' });
    expect(ok.statusCode).toBe(200);
    expect((await get(cookie)).json().timezone).toBe('Europe/Berlin');
  });

  it('rejects an empty body', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await patch(cookie, {});
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_request');
  });

  it('needs a session', async () => {
    expect((await get()).statusCode).toBe(401);
    expect(
      (await patch(undefined, { defaultAutonomy: 'ask' })).statusCode,
    ).toBe(401);
  });

  it('leaves /settings/notifications to the notifications area', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/settings/notifications',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
  });
});

describe('/api/v1/settings with FEATURE_CODEX on', () => {
  let codexDeps: TestDeps;
  let codexApp: FastifyInstance;

  beforeAll(async () => {
    codexDeps = await createTestDeps({ config: { FEATURE_CODEX: true } });
    codexApp = await buildApp(codexDeps);
    await codexApp.ready();
  });

  afterAll(async () => {
    await codexApp?.close();
    await codexDeps?.close();
  });

  it('saves Codex as the default provider and shows features.codex', async () => {
    const { cookie } = await signUpAndLogIn(codexApp, codexDeps);
    const headers = { cookie };
    const res = await codexApp.inject({
      method: 'PATCH',
      url: '/api/v1/settings',
      headers,
      payload: { defaultProvider: 'codex' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      defaultProvider: 'codex',
      features: { slack: false, codex: true },
    });
    const got = await codexApp.inject({ method: 'GET', url: '/api/v1/settings', headers });
    expect(got.json()).toMatchObject({
      defaultProvider: 'codex',
      features: { codex: true },
    });
  });
});
