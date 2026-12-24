import { jwtVerify, SignJWT } from 'jose';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from '../deps.js';

/** Dashboard login (data model §2): an HS256 JWT `{ sub, iat }` in an httpOnly cookie, 30 days. */
export const SESSION_COOKIE = 'gx_session';
export const SESSION_TTL_SECONDS = 30 * 24 * 3600;

type SessionDeps = Pick<Deps, 'config' | 'clock'>;

function key(deps: SessionDeps): Uint8Array {
  return new TextEncoder().encode(`${deps.config.JWT_SECRET}:session`);
}

export async function issueSession(
  deps: SessionDeps,
  reply: FastifyReply,
  userId: string,
): Promise<void> {
  const iat = Math.floor(deps.clock.now().getTime() / 1000);
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuedAt(iat)
    .setExpirationTime(iat + SESSION_TTL_SECONDS)
    .sign(key(deps));
  reply.setCookie(SESSION_COOKIE, jwt, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: deps.config.APP_URL.startsWith('https://'),
    maxAge: SESSION_TTL_SECONDS,
  });
}

export function clearSession(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}

/** The verified session claims, or `null` when the cookie is missing, invalid or expired. */
export async function readSession(
  deps: SessionDeps,
  req: FastifyRequest,
): Promise<{ sub: string; iat: number } | null> {
  const token = req.cookies?.[SESSION_COOKIE];
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, key(deps), {
      algorithms: ['HS256'],
      currentDate: deps.clock.now(),
    });
    if (
      typeof payload.sub !== 'string' ||
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number'
    ) {
      return null;
    }
    if (payload.exp * 1000 <= deps.clock.now().getTime()) return null;
    return { sub: payload.sub, iat: payload.iat };
  } catch {
    return null;
  }
}
