import type { FastifyInstance } from 'fastify';
import { createTestDeps, type TestDeps } from '../test/helpers.js';
import { buildApp } from './app.js';
import type { Config } from './config.js';
import { clientIp } from './lib/client-ip.js';

// Per-IP rate limits key on `clientIp(req)`. A client-written `X-Forwarded-For` must never move it.

let n = 0;
const spoofed = () => `203.0.113.${(++n % 250) + 1}`;

const client = {
  client_name: 'Spoofer',
  redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
  token_endpoint_auth_method: 'none',
};

async function setUp(config: Partial<Config> = {}) {
  const deps = await createTestDeps({ config });
  const app = await buildApp(deps);
  app.get('/test/ip', async (req) => ({ ip: clientIp(req) }));
  app.get(
    '/test/limited',
    { config: { rateLimit: { max: 2, timeWindow: '1 minute' } } },
    async () => ({ ok: true }),
  );
  await app.ready();
  return { deps, app };
}

describe('TRUST_PROXY unset (dev, tests)', () => {
  let deps: TestDeps;
  let app: FastifyInstance;
  beforeAll(async () => ({ deps, app } = await setUp()));
  afterAll(async () => {
    await app?.close();
    await deps?.close();
  });

  const post = (url: string, body: object, remoteAddress: string) =>
    app.inject({
      method: 'POST',
      url,
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': spoofed(),
        'fly-client-ip': spoofed(),
      },
      payload: JSON.stringify(body),
      remoteAddress,
    });

  it('ignores X-Forwarded-For and Fly-Client-IP: the key is the socket address', async () => {
    const res = await app.inject({
      url: '/test/ip',
      headers: {
        'x-forwarded-for': '198.51.100.7',
        'fly-client-ip': '198.51.100.8',
      },
      remoteAddress: '10.9.0.1',
    });
    expect(res.json()).toEqual({ ip: '10.9.0.1' });
  });

  it('still limits a client that sends a new X-Forwarded-For every time', async () => {
    const limited = () =>
      app.inject({
        url: '/test/limited',
        headers: { 'x-forwarded-for': spoofed() },
        remoteAddress: '10.9.0.2',
      });
    expect((await limited()).statusCode).toBe(200);
    expect((await limited()).statusCode).toBe(200);
    const res = await limited();
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('rate_limited');
  });

  it('limits signup (5/hour)', async () => {
    const ip = '10.9.0.3';
    for (let i = 0; i < 5; i++) {
      const res = await post(
        '/api/v1/auth/signup',
        { email: `xff${i}@example.com`, password: 'x' },
        ip,
      );
      expect(res.statusCode, `request ${i + 1}`).toBe(400);
    }
    const res = await post(
      '/api/v1/auth/signup',
      { email: 'xff5@example.com', password: 'x' },
      ip,
    );
    expect(res.statusCode).toBe(429);
  });

  it('limits login (10 per 15 minutes per IP and email)', async () => {
    const ip = '10.9.0.4';
    const body = { email: 'nobody@example.com', password: 'wrong-password-1' };
    for (let i = 0; i < 10; i++) {
      const res = await post('/api/v1/auth/login', body, ip);
      expect(res.statusCode, `request ${i + 1}`).not.toBe(429);
    }
    expect((await post('/api/v1/auth/login', body, ip)).statusCode).toBe(429);
  });

  it('limits password reset requests (3/hour per IP and email)', async () => {
    const ip = '10.9.0.5';
    const body = { email: 'reset-xff@example.com' };
    for (let i = 0; i < 3; i++) {
      const res = await post('/api/v1/auth/reset-request', body, ip);
      expect(res.statusCode, `request ${i + 1}`).not.toBe(429);
    }
    expect(
      (await post('/api/v1/auth/reset-request', body, ip)).statusCode,
    ).toBe(429);
  });

  it('limits OAuth client registration (30/hour)', async () => {
    const ip = '10.9.0.6';
    for (let i = 0; i < 30; i++) {
      const res = await post('/oidc/reg', client, ip);
      expect(res.statusCode, `request ${i + 1}`).toBe(201);
    }
    const res = await post('/oidc/reg', client, ip);
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('rate_limited');
  });

  it('limits the OAuth token endpoint (120/minute)', async () => {
    const token = () =>
      app.inject({
        method: 'POST',
        url: '/oidc/token',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': spoofed(),
        },
        payload: 'grant_type=authorization_code&code=nope&client_id=nope',
        remoteAddress: '10.9.0.7',
      });
    for (let i = 0; i < 120; i++) await token();
    expect((await token()).statusCode).toBe(429);
  });
});

describe('TRUST_PROXY=fly', () => {
  let deps: TestDeps;
  let app: FastifyInstance;
  beforeAll(async () => ({ deps, app } = await setUp({ TRUST_PROXY: 'fly' })));
  afterAll(async () => {
    await app?.close();
    await deps?.close();
  });

  // Every request reaches the machine from Fly's proxy.
  const FLY_PROXY = '172.16.0.1';
  const viaFly = (url: string, realClient: string, body?: object) =>
    app.inject({
      method: body ? 'POST' : 'GET',
      url,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        // Fly appends to whatever the client sent; the client controls the rest.
        'x-forwarded-for': `${spoofed()}, ${realClient}`,
        'fly-client-ip': realClient,
      },
      ...(body ? { payload: JSON.stringify(body) } : {}),
      remoteAddress: FLY_PROXY,
    });

  it('keys on Fly-Client-IP, not X-Forwarded-For or the proxy address', async () => {
    const res = await viaFly('/test/ip', '192.0.2.10');
    expect(res.json()).toEqual({ ip: '192.0.2.10' });
  });

  it('falls back to the socket address without Fly-Client-IP', async () => {
    const res = await app.inject({
      url: '/test/ip',
      headers: { 'x-forwarded-for': '198.51.100.7' },
      remoteAddress: '10.9.1.1',
    });
    expect(res.json()).toEqual({ ip: '10.9.1.1' });
  });

  it('limits each real client on its own, whatever it puts in X-Forwarded-For', async () => {
    expect((await viaFly('/test/limited', '192.0.2.20')).statusCode).toBe(200);
    expect((await viaFly('/test/limited', '192.0.2.20')).statusCode).toBe(200);
    expect((await viaFly('/test/limited', '192.0.2.20')).statusCode).toBe(429);
    // Another client behind the same proxy has its own bucket.
    expect((await viaFly('/test/limited', '192.0.2.21')).statusCode).toBe(200);
  });

  it('limits signup and OAuth client registration on the real client', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await viaFly('/api/v1/auth/signup', '192.0.2.30', {
        email: `fly${i}@example.com`,
        password: 'x',
      });
      expect(res.statusCode, `signup ${i + 1}`).toBe(400);
    }
    expect(
      (
        await viaFly('/api/v1/auth/signup', '192.0.2.30', {
          email: 'fly5@example.com',
          password: 'x',
        })
      ).statusCode,
    ).toBe(429);

    for (let i = 0; i < 30; i++) {
      const res = await viaFly('/oidc/reg', '192.0.2.31', client);
      expect(res.statusCode, `registration ${i + 1}`).toBe(201);
    }
    expect((await viaFly('/oidc/reg', '192.0.2.31', client)).statusCode).toBe(
      429,
    );
  });
});

describe('TRUST_PROXY=openshift', () => {
  let deps: TestDeps;
  let app: FastifyInstance;
  beforeAll(
    async () => ({ deps, app } = await setUp({ TRUST_PROXY: 'openshift' })),
  );
  afterAll(async () => {
    await app?.close();
    await deps?.close();
  });

  // Every request reaches the pod from the router, which writes the client's address.
  const ROUTER = '10.0.1.5';
  const viaRouter = (url: string, xff?: string | string[]) =>
    app.inject({
      url,
      headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
      remoteAddress: ROUTER,
    });

  it('keys on the right-most X-Forwarded-For entry', async () => {
    expect((await viaRouter('/test/ip', '1.2.3.4, 9.9.9.9')).json()).toEqual({
      ip: '9.9.9.9',
    });
    expect((await viaRouter('/test/ip', ' 9.9.9.8 , ')).json()).toEqual({
      ip: '9.9.9.8',
    });
  });

  it('rate-limits 1.2.3.4, 9.9.9.9 as 9.9.9.9, whatever the left-most entry', async () => {
    expect((await viaRouter('/test/limited', '1.2.3.4, 9.9.9.9')).statusCode).toBe(200);
    expect((await viaRouter('/test/limited', `${spoofed()}, 9.9.9.9`)).statusCode).toBe(200);
    // Changing only the left-most entry doesn't escape the limit.
    const res = await viaRouter('/test/limited', `${spoofed()}, 9.9.9.9`);
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('rate_limited');
    // A different right-most entry is another client.
    expect((await viaRouter('/test/limited', '1.2.3.4, 9.9.9.10')).statusCode).toBe(200);
  });

  it('falls back to the socket address without X-Forwarded-For', async () => {
    expect((await viaRouter('/test/ip')).json()).toEqual({ ip: ROUTER });
    expect((await viaRouter('/test/ip', '')).json()).toEqual({ ip: ROUTER });
  });

  it('limits OAuth client registration on the real client', async () => {
    const reg = (xff: string) =>
      app.inject({
        method: 'POST',
        url: '/oidc/reg',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': xff },
        payload: JSON.stringify(client),
        remoteAddress: ROUTER,
      });
    for (let i = 0; i < 30; i++) {
      const res = await reg(`${spoofed()}, 192.0.2.41`);
      expect(res.statusCode, `registration ${i + 1}`).toBe(201);
    }
    expect((await reg(`${spoofed()}, 192.0.2.41`)).statusCode).toBe(429);
  });
});

describe('RATE_LIMITS=false (the e2e suite’s server)', () => {
  const signups = async (app: FastifyInstance, ip: string) => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/signup',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ email: `off${i}@example.com`, password: 'x' }),
        remoteAddress: ip,
      });
      codes.push(res.statusCode);
    }
    return codes;
  };

  it('lets every signup through from one address', async () => {
    const { deps, app } = await setUp({ RATE_LIMITS: false });
    try {
      expect(await signups(app, '10.9.1.1')).not.toContain(429);
      const limited = await app.inject({ url: '/test/limited', remoteAddress: '10.9.1.1' });
      expect(limited.statusCode).toBe(200);
    } finally {
      await app.close();
      await deps.close();
    }
  });

  it('is ignored in production', async () => {
    const { deps, app } = await setUp({ RATE_LIMITS: false, NODE_ENV: 'production' });
    try {
      expect(await signups(app, '10.9.1.2')).toContain(429);
    } finally {
      await app.close();
      await deps.close();
    }
  });
});
