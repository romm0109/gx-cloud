import { SignJWT, exportJWK, generateKeyPair, createLocalJWKSet } from 'jose';
import { TestClock } from '../../lib/clock.js';
import { FakeGoogleClient } from './fake.js';
import { HttpGoogleClient } from './http.js';

const config = {
  GOOGLE_CLIENT_ID: 'client-id',
  GOOGLE_CLIENT_SECRET: 'client-secret',
  PUBLIC_API_URL: 'http://api.test',
};

async function setup() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  const keySet = createLocalJWKSet({ keys: [jwk] });
  const clock = new TestClock();
  const sign = (
    claims: Record<string, unknown> = {},
    o: { iss?: string; aud?: string; exp?: number } = {},
  ) =>
    new SignJWT({
      email: 'ana@example.com',
      email_verified: true,
      nonce: 'n1',
      ...claims,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setSubject('sub-1')
      .setIssuer(o.iss ?? 'https://accounts.google.com')
      .setAudience(o.aud ?? 'client-id')
      .setIssuedAt(Math.floor(clock.now().getTime() / 1000))
      .setExpirationTime(
        o.exp ?? Math.floor(clock.now().getTime() / 1000) + 3600,
      )
      .sign(privateKey);
  const client = (res: () => Response | Promise<Response>) => {
    const calls: { url: string; body: URLSearchParams }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: init.body as URLSearchParams });
      return res();
    }) as unknown as typeof fetch;
    return {
      calls,
      client: new HttpGoogleClient(config, { clock, fetch: fetchFn, keySet }),
    };
  };
  const tokenRes = (idToken: string) =>
    new Response(JSON.stringify({ id_token: idToken }), { status: 200 });
  return { sign, client, clock, tokenRes };
}

const input = { code: 'c', codeVerifier: 'v', nonce: 'n1' };

describe('HttpGoogleClient', () => {
  it('builds the authorize URL', async () => {
    const { client } = await setup();
    const u = new URL(
      client(() => new Response()).client.authorizeUrl({
        state: 's',
        nonce: 'n',
        codeChallenge: 'ch',
      }),
    );
    expect(u.origin + u.pathname).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth',
    );
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: 'client-id',
      redirect_uri: 'http://api.test/api/v1/auth/google/callback',
      response_type: 'code',
      scope: 'openid email profile',
      state: 's',
      nonce: 'n',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
  });

  it('returns the identity of a valid token and posts the code', async () => {
    const { sign, client, tokenRes } = await setup();
    const { client: c, calls } = client(async () => tokenRes(await sign()));
    await expect(c.exchangeCode(input)).resolves.toEqual({
      subject: 'sub-1',
      email: 'ana@example.com',
      emailVerified: true,
    });
    expect(calls[0]!.url).toBe('https://oauth2.googleapis.com/token');
    expect(Object.fromEntries(calls[0]!.body)).toMatchObject({
      grant_type: 'authorization_code',
      code: 'c',
      code_verifier: 'v',
      client_id: 'client-id',
      client_secret: 'client-secret',
    });
  });

  it('reports email_verified false', async () => {
    const { sign, client, tokenRes } = await setup();
    const { client: c } = client(async () =>
      tokenRes(await sign({ email_verified: false })),
    );
    expect((await c.exchangeCode(input)).emailVerified).toBe(false);
  });

  it.each([
    ['wrong issuer', { iss: 'https://evil.example' }, {}],
    ['wrong audience', { aud: 'other' }, {}],
    ['nonce mismatch', {}, { nonce: 'other' }],
  ])('rejects %s', async (_n, opts, claims) => {
    const { sign, client, tokenRes } = await setup();
    const { client: c } = client(async () =>
      tokenRes(await sign(claims, opts)),
    );
    await expect(c.exchangeCode(input)).rejects.toMatchObject({
      code: 'google_oauth_failed',
    });
  });

  it('rejects an expired token', async () => {
    const { sign, client, tokenRes, clock } = await setup();
    const token = await sign();
    const { client: c } = client(() => tokenRes(token));
    clock.advance(2 * 3600_000);
    await expect(c.exchangeCode(input)).rejects.toMatchObject({
      code: 'google_oauth_failed',
    });
  });

  it('maps a 4xx from the token endpoint to google_oauth_failed', async () => {
    const { client } = await setup();
    const { client: c } = client(() => new Response('{}', { status: 400 }));
    await expect(c.exchangeCode(input)).rejects.toMatchObject({
      code: 'google_oauth_failed',
    });
  });

  it('maps a 5xx and a network error to google_unavailable', async () => {
    const { client } = await setup();
    await expect(
      client(() => new Response('', { status: 503 })).client.exchangeCode(
        input,
      ),
    ).rejects.toMatchObject({ code: 'google_unavailable' });
    await expect(
      client(() => {
        throw new TypeError('fetch failed');
      }).client.exchangeCode(input),
    ).rejects.toMatchObject({ code: 'google_unavailable' });
  });
});

describe('FakeGoogleClient', () => {
  const fake = () => new FakeGoogleClient(config);
  const roundTrip = (f: FakeGoogleClient, nonce = 'n') => {
    const u = new URL(
      f.authorizeUrl({ state: 's', nonce: 'n', codeChallenge: 'c' }),
    );
    expect(u.origin + u.pathname).toBe(
      'http://api.test/api/v1/auth/google/callback',
    );
    expect(u.searchParams.get('state')).toBe('s');
    return f.exchangeCode({
      code: u.searchParams.get('code')!,
      codeVerifier: 'v',
      nonce,
    });
  };

  it('round-trips the next identity and checks the nonce', async () => {
    const f = fake();
    await expect(roundTrip(f)).resolves.toMatchObject({ emailVerified: true });
    f.setNextIdentity({ subject: 'x', email: 'x@y.z', emailVerified: false });
    await expect(roundTrip(f)).resolves.toEqual({
      subject: 'x',
      email: 'x@y.z',
      emailVerified: false,
    });
    await expect(roundTrip(f, 'wrong')).rejects.toMatchObject({
      code: 'google_oauth_failed',
    });
  });

  it('fails the next exchange on request', async () => {
    const f = fake();
    f.failNextExchange('unavailable');
    await expect(roundTrip(f)).rejects.toMatchObject({
      code: 'google_unavailable',
    });
    await expect(roundTrip(f)).resolves.toBeDefined();
  });
});
