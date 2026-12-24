import { startFakeOpenAI, type FakeOpenAI } from './fake-openai.js';

describe('fake OpenAI', () => {
  let fake: FakeOpenAI;
  beforeAll(async () => {
    fake = await startFakeOpenAI();
  });
  afterAll(() => fake.close());

  const models = (key: string) =>
    fetch(`${fake.url}/models`, { headers: { authorization: `Bearer ${key}` } });

  it('accepts only sk-valid Bearer keys', async () => {
    expect((await models('sk-valid-dev-0000000000000000')).status).toBe(200);
    const bad = await models('sk-proj-nope');
    expect(bad.status).toBe(401);
    expect(await bad.json()).toMatchObject({
      error: { code: 'invalid_api_key' },
    });
    expect((await fetch(`${fake.url}/models`)).status).toBe(401);
  });

  it('can fail every call', async () => {
    fake.failWith(500);
    expect((await models('sk-valid-dev-0000000000000000')).status).toBe(500);
    fake.failWith(null);
    expect((await models('sk-valid-dev-0000000000000000')).status).toBe(200);
  });
});

describe('fake OpenAI outages', () => {
  let fake: FakeOpenAI;
  let now = 1_800_000_000_000;
  beforeAll(async () => {
    fake = await startFakeOpenAI({ now: () => now });
  });
  afterAll(() => fake.close());

  const models = () =>
    fetch(`${fake.url}/models`, {
      headers: { authorization: 'Bearer sk-valid-dev-0000000000000000' },
    });

  it('POST /_gx/fail answers the status with the reset headers until untilMs, then 200 again', async () => {
    const root = fake.url.replace(/\/v1$/, '');
    const fail = await fetch(`${root}/_gx/fail`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        status: 429,
        untilMs: now + 60_000,
        resetAt: now + 90_000,
        message: 'Quota',
      }),
    });
    expect(fail.status).toBe(204);
    const limited = await models();
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('90');
    expect(limited.headers.get('x-ratelimit-reset-requests')).toBe('90s');
    expect(await limited.json()).toMatchObject({
      error: { message: 'Quota', code: 'rate_limit_exceeded' },
    });

    now += 60_000;
    expect((await models()).status).toBe(200);
  });

  it('fail() can be cleared with status null', async () => {
    fake.fail({ status: 503, untilMs: now + 1000 });
    expect((await models()).status).toBe(503);
    fake.fail({ status: null });
    expect((await models()).status).toBe(200);
  });
});
