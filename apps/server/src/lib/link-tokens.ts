import { decodeJwt, errors, jwtVerify, SignJWT } from 'jose';
import type { Deps } from '../deps.js';
import { AppError } from './errors.js';

/** Signed email links (data model §2): nothing is stored, the token carries everything. */
export type LinkPurpose = 'verify' | 'reset' | 'review';

export interface LinkClaims {
  sub: string;
  purpose: LinkPurpose;
  email?: string;
  iat: number;
  exp: number;
}

type LinkDeps = Pick<Deps, 'config' | 'clock'>;

const MESSAGES: Record<LinkPurpose, { invalid: string; expired: string }> = {
  verify: {
    invalid: 'This verification link is no longer valid. Request a new one.',
    expired: 'This verification link expired. Request a new one.',
  },
  reset: {
    invalid: 'This reset link is no longer valid. Request a new one.',
    expired: 'This reset link expired. Request a new one.',
  },
  review: {
    invalid: 'This review link is not valid.',
    expired: 'This review link expired.',
  },
};

function key(deps: LinkDeps, keySuffix?: string): Uint8Array {
  return new TextEncoder().encode(
    `${deps.config.JWT_SECRET}:link:${keySuffix ?? ''}`,
  );
}

export async function signLinkToken(
  deps: LinkDeps,
  claims: { sub: string; purpose: LinkPurpose; email?: string },
  opts: { expiresInSeconds: number; keySuffix?: string },
): Promise<string> {
  const iat = Math.floor(deps.clock.now().getTime() / 1000);
  const payload: Record<string, unknown> = { purpose: claims.purpose };
  if (claims.email !== undefined) payload.email = claims.email;
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(claims.sub)
    .setIssuedAt(iat)
    .setExpirationTime(iat + opts.expiresInSeconds)
    .sign(key(deps, opts.keySuffix));
}

/** Verifies `token` for `purpose`. Throws `400 link_invalid` or `400 link_expired`. */
export async function verifyLinkToken(
  deps: LinkDeps,
  token: string,
  purpose: LinkPurpose,
  opts: { keySuffix?: string } = {},
): Promise<LinkClaims> {
  const msg = MESSAGES[purpose];
  let payload;
  try {
    ({ payload } = await jwtVerify(token, key(deps, opts.keySuffix), {
      algorithms: ['HS256'],
      currentDate: deps.clock.now(),
    }));
  } catch (err) {
    if (err instanceof errors.JWTExpired)
      throw new AppError(400, 'link_expired', msg.expired);
    throw new AppError(400, 'link_invalid', msg.invalid);
  }
  if (
    payload.purpose !== purpose ||
    typeof payload.sub !== 'string' ||
    typeof payload.exp !== 'number'
  ) {
    throw new AppError(400, 'link_invalid', msg.invalid);
  }
  if (payload.exp * 1000 <= deps.clock.now().getTime())
    throw new AppError(400, 'link_expired', msg.expired);
  return {
    sub: payload.sub,
    purpose,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    iat: typeof payload.iat === 'number' ? payload.iat : 0,
    exp: payload.exp,
  };
}

/** The unverified `sub`, so a caller can load the user before verifying with a per-user key suffix. */
export function peekLinkToken(token: string): string | null {
  try {
    const { sub } = decodeJwt(token);
    return typeof sub === 'string' ? sub : null;
  } catch {
    return null;
  }
}
