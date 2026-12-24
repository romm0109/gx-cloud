import { startFakeAnthropic, type FakeAnthropic } from './fake-anthropic.js';

describe('fake Anthropic', () => {
  let fake: FakeAnthropic;
  beforeAll(async () => {
    fake = await startFakeAnthropic();
  });
  afterAll(() => fake.close());

  it('accepts only sk-ant-valid keys', async () => {
    const ok = await fetch(`${fake.url}/v1/models`, {
      headers: { 'x-api-key': 'sk-ant-valid-1' },
    });
    expect(ok.status).toBe(200);
    const bad = await fetch(`${fake.url}/v1/models`, {
      headers: { 'x-api-key': 'sk-ant-nope' },
    });
    expect(bad.status).toBe(401);
    expect(await bad.json()).toMatchObject({
      type: 'error',
      error: { type: 'authentication_error' },
    });
  });

  it('streams a message and records the request', async () => {
    const res = await fetch(`${fake.url}/v1/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': 'sk-ant-valid-1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'm', messages: [] }),
    });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('message_start');
    expect(text).toContain('"text":"ok"');
    expect(text).toContain('message_stop');
    expect(fake.requests).toEqual([
      {
        path: '/v1/messages',
        apiKey: 'sk-ant-valid-1',
        body: { model: 'm', messages: [] },
      },
    ]);
  });

  it('accepts the fake Claude login as a Bearer token, and nothing else', async () => {
    const call = (auth: string) =>
      fetch(`${fake.url}/v1/messages`, {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', messages: [] }),
      });
    const ok = await call('Bearer fake-claude-login');
    expect(ok.status).toBe(200);
    await ok.text();
    expect(fake.requests.at(-1)).toMatchObject({
      apiKey: undefined,
      authToken: 'fake-claude-login',
    });
    const bad = await call('Bearer gxr_some_run_token');
    expect(bad.status).toBe(401);
  });
});

describe('fake Anthropic outages', () => {
  let fake: FakeAnthropic;
  let now = 1_800_000_000_000;
  beforeAll(async () => {
    fake = await startFakeAnthropic({ now: () => now });
  });
  afterAll(() => fake.close());

  const message = () =>
    fetch(`${fake.url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': 'sk-ant-valid-1', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [] }),
    });

  it('POST /_gx/fail answers the status with the reset headers until untilMs, then 200 again', async () => {
    const fail = await fetch(`${fake.url}/_gx/fail`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 429, untilMs: now + 60_000, resetAt: now + 120_000 }),
    });
    expect(fail.status).toBe(204);
    const limited = await message();
    expect(limited.status).toBe(429);
    expect(limited.headers.get('anthropic-ratelimit-unified-reset')).toBe(
      String((now + 120_000) / 1000),
    );
    expect(limited.headers.get('retry-after')).toBe('120');
    expect(await limited.json()).toEqual({
      type: 'error',
      error: { type: 'rate_limit_error', message: expect.any(String) },
    });
    expect((await fetch(`${fake.url}/v1/models`)).status).toBe(429);

    now += 60_000;
    const ok = await message();
    expect(ok.status).toBe(200);
    await ok.text();
  });

  it('fail() answers an overloaded 529 with the given message, without headers when no resetAt', async () => {
    fake.fail({ status: 529, untilMs: now + 1000, message: 'Busy' });
    const res = await message();
    expect(res.status).toBe(529);
    expect(res.headers.get('retry-after')).toBeNull();
    expect(res.headers.get('anthropic-ratelimit-unified-reset')).toBeNull();
    expect(await res.json()).toEqual({
      type: 'error',
      error: { type: 'overloaded_error', message: 'Busy' },
    });
  });

  it('clears with status null or untilMs 0, and refuses other statuses', async () => {
    fake.fail({ status: 503, untilMs: now + 1000 });
    expect((await message()).status).toBe(503);
    await fetch(`${fake.url}/_gx/fail`, {
      method: 'POST',
      body: JSON.stringify({ status: null }),
    });
    expect((await message()).status).toBe(200);
    fake.fail({ status: 503, untilMs: now + 1000 });
    fake.fail({ status: 503, untilMs: 0 });
    expect((await message()).status).toBe(200);
    const bad = await fetch(`${fake.url}/_gx/fail`, {
      method: 'POST',
      body: JSON.stringify({ status: 500, untilMs: now + 1000 }),
    });
    expect(bad.status).toBe(400);
  });
});
