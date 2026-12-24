import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { googleRedirectUri, type Config } from '../../config.js';
import type { Clock } from '../../lib/clock.js';
import { googleOauthFailed, googleUnavailable } from './errors.js';
import type { GoogleClient, GoogleIdentity } from './types.js';

type GoogleConfig = Pick<
  Config,
  'GOOGLE_CLIENT_ID' | 'GOOGLE_CLIENT_SECRET' | 'PUBLIC_API_URL'
>;

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

export interface HttpGoogleClientOptions {
  clock: Clock;
  fetch?: typeof fetch;
  /** The key set the ID token is checked against; Google's published certs by default. */
  keySet?: JWTVerifyGetKey;
}

export class HttpGoogleClient implements GoogleClient {
  private readonly fetchFn: typeof fetch;
  private readonly clock: Clock;
  private keySet: JWTVerifyGetKey | undefined;

  constructor(
    private readonly config: GoogleConfig,
    options: HttpGoogleClientOptions,
  ) {
    this.fetchFn = options.fetch ?? fetch;
    this.clock = options.clock;
    this.keySet = options.keySet;
  }

  authorizeUrl(input: {
    state: string;
    nonce: string;
    codeChallenge: string;
  }): string {
    const q = new URLSearchParams({
      client_id: this.config.GOOGLE_CLIENT_ID,
      redirect_uri: googleRedirectUri(this.config),
      response_type: 'code',
      scope: 'openid email profile',
      state: input.state,
      nonce: input.nonce,
      code_challenge: input.codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    return `${AUTH_URL}?${q.toString()}`;
  }

  async exchangeCode(input: {
    code: string;
    codeVerifier: string;
    nonce: string;
  }): Promise<GoogleIdentity> {
    let res: Response;
    try {
      res = await this.fetchFn(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: input.code,
          code_verifier: input.codeVerifier,
          client_id: this.config.GOOGLE_CLIENT_ID,
          client_secret: this.config.GOOGLE_CLIENT_SECRET,
          redirect_uri: googleRedirectUri(this.config),
        }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw googleUnavailable();
    }
    if (res.status >= 500) throw googleUnavailable();
    if (!res.ok) throw googleOauthFailed();

    let idToken: unknown;
    try {
      idToken = ((await res.json()) as { id_token?: unknown }).id_token;
    } catch {
      throw googleOauthFailed();
    }
    if (typeof idToken !== 'string' || !idToken) throw googleOauthFailed();

    this.keySet ??= createRemoteJWKSet(new URL(CERTS_URL));
    let payload;
    try {
      ({ payload } = await jwtVerify(idToken, this.keySet, {
        issuer: ['https://accounts.google.com', 'accounts.google.com'],
        audience: this.config.GOOGLE_CLIENT_ID,
        currentDate: this.clock.now(),
      }));
    } catch (err) {
      // Failing to fetch the certs is Google's (or the network's) fault, not the token's.
      const code = (err as { code?: string }).code;
      if (
        !(err instanceof errors.JOSEError) ||
        code === 'ERR_JWKS_TIMEOUT' ||
        code === 'ERR_JOSE_GENERIC'
      )
        throw googleUnavailable();
      throw googleOauthFailed();
    }
    if (payload.nonce !== input.nonce) throw googleOauthFailed();
    if (typeof payload.sub !== 'string' || typeof payload.email !== 'string')
      throw googleOauthFailed();
    return {
      subject: payload.sub,
      email: payload.email,
      emailVerified: payload.email_verified === true,
    };
  }
}
