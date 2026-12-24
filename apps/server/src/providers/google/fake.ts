import { googleRedirectUri, type Config } from '../../config.js';
import { googleOauthFailed, googleUnavailable } from './errors.js';
import type { GoogleClient, GoogleIdentity } from './types.js';

export const FAKE_GOOGLE_IDENTITY: GoogleIdentity = {
  subject: 'gx-dev-google-user',
  email: 'dev@example.com',
  emailVerified: true,
};

interface FakeCode {
  sub: string;
  email: string;
  emailVerified: boolean;
  nonce: string;
}

/** GOOGLE_MODE=fake and tests: the authorize URL goes straight back to our callback. */
export class FakeGoogleClient implements GoogleClient {
  private next: GoogleIdentity = FAKE_GOOGLE_IDENTITY;
  private failure: 'unavailable' | 'invalid' | null = null;

  constructor(private readonly config: Pick<Config, 'PUBLIC_API_URL'>) {}

  setNextIdentity(identity: GoogleIdentity): void {
    this.next = identity;
  }

  failNextExchange(kind: 'unavailable' | 'invalid'): void {
    this.failure = kind;
  }

  authorizeUrl(input: {
    state: string;
    nonce: string;
    codeChallenge: string;
    fakeIdentity?: Partial<GoogleIdentity>;
  }): string {
    const id = { ...this.next, ...input.fakeIdentity };
    const payload: FakeCode = {
      sub: id.subject,
      email: id.email,
      emailVerified: id.emailVerified,
      nonce: input.nonce,
    };
    const code = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const q = new URLSearchParams({ code, state: input.state });
    return `${googleRedirectUri(this.config)}?${q.toString()}`;
  }

  async exchangeCode(input: {
    code: string;
    codeVerifier: string;
    nonce: string;
  }): Promise<GoogleIdentity> {
    const failure = this.failure;
    this.failure = null;
    if (failure === 'unavailable') throw googleUnavailable();
    if (failure === 'invalid') throw googleOauthFailed();
    let decoded: FakeCode;
    try {
      decoded = JSON.parse(
        Buffer.from(input.code, 'base64url').toString('utf8'),
      ) as FakeCode;
    } catch {
      throw googleOauthFailed();
    }
    if (!decoded || decoded.nonce !== input.nonce || !decoded.sub)
      throw googleOauthFailed();
    return {
      subject: decoded.sub,
      email: decoded.email,
      emailVerified: decoded.emailVerified === true,
    };
  }
}
