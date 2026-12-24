export interface GoogleIdentity {
  subject: string;
  email: string;
  emailVerified: boolean;
}

export interface GoogleClient {
  authorizeUrl(input: {
    state: string;
    nonce: string;
    codeChallenge: string;
    /** Only the fake client reads this (GOOGLE_MODE=fake): the identity to answer with. */
    fakeIdentity?: Partial<GoogleIdentity>;
  }): string;
  /**
   * Trades the code for an ID token and verifies it, nonce included.
   * Throws `google_unavailable` (network, 5xx) or `google_oauth_failed` (4xx, bad token).
   */
  exchangeCode(input: {
    code: string;
    codeVerifier: string;
    nonce: string;
  }): Promise<GoogleIdentity>;
}
