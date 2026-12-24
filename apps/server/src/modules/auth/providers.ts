import type { GoogleIdentity } from '../../providers/google/types.js';
import { createHash, randomBytes } from 'node:crypto';
import {
  TERMS_VERSION,
  type AuthErrorCode,
  type AuthIntent,
  type AuthProvider,
} from '@graph-execution-cloud/contracts';
import {
  githubConnections,
  userIdentities,
  users,
  withTx,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { jwtVerify, SignJWT } from 'jose';
import type { Deps } from '../../deps.js';
import { approvalRequired, initialApproval } from '../../lib/approval.js';
import type { UserRow } from '../../lib/auth.js';
import { AppError, errorHandler } from '../../lib/errors.js';
import { disconnectAllApps } from '../connected-apps/service.js';
import { saveConnection } from '../github/service.js';
import {
  isUniqueViolation,
  markEmailVerified,
  queueSignupReview,
  queueVerifyEmail,
} from './service.js';

/**
 * Sign-in with an identity provider (Google now, GitHub next): the shared parts (the `gx_oauth`
 * cookie, `next` validation, error redirects, user creation and auto-link) and the Google flow.
 */

export const OAUTH_COOKIE = 'gx_oauth';
export const OAUTH_TTL_SECONDS = 600;
const OAUTH_PURPOSE = 'oauth_sign_in';
const OAUTH_COOKIE_PATH = '/api/v1';
const DEFAULT_NEXT = '/home';

export type StartPage = 'login' | 'signup' | 'settings' | 'connect';

export interface OAuthClaims {
  provider: AuthProvider;
  intent: AuthIntent;
  next: string;
  state: string;
  nonce: string;
  codeVerifier: string;
  startPage: StartPage;
  /** Whether the start request carried a valid `next` (else a new account lands on /onboarding). */
  nextExplicit?: boolean;
  /** The logged-in user, for `intent=link`. */
  sub?: string;
}

const appUrl = (deps: Pick<Deps, 'config'>) =>
  deps.config.APP_URL.replace(/\/$/, '');

/** Only same-site paths: starts with `/`, not `//` or `/\`. Anything else becomes `/home`. */
export function safeNext(next?: string): string {
  if (
    typeof next !== 'string' ||
    !next.startsWith('/') ||
    next.startsWith('//') ||
    next.startsWith('/\\')
  )
    return DEFAULT_NEXT;
  return next;
}

export function startPageFor(intent: AuthIntent, next: string): StartPage {
  if (intent === 'link') return 'settings';
  if (next.startsWith('/connect/')) return 'connect';
  if (intent === 'signup') return 'signup';
  return 'login';
}

const randomToken = () => randomBytes(32).toString('base64url');

/* ---------------- The gx_oauth cookie ---------------- */

function cookieKey(deps: Pick<Deps, 'config'>): Uint8Array {
  return new TextEncoder().encode(deps.config.JWT_SECRET);
}

async function signOAuthCookie(
  deps: Deps,
  claims: OAuthClaims,
): Promise<string> {
  const iat = Math.floor(deps.clock.now().getTime() / 1000);
  return new SignJWT({ ...claims, purpose: OAUTH_PURPOSE })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt(iat)
    .setExpirationTime(iat + OAUTH_TTL_SECONDS)
    .sign(cookieKey(deps));
}

async function verifyOAuthCookie(
  deps: Deps,
  token: string,
  provider: AuthProvider,
): Promise<OAuthClaims | null> {
  try {
    const { payload } = await jwtVerify(token, cookieKey(deps), {
      algorithms: ['HS256'],
      currentDate: deps.clock.now(),
    });
    if (payload.purpose !== OAUTH_PURPOSE || payload.provider !== provider)
      return null;
    if (
      typeof payload.exp !== 'number' ||
      payload.exp * 1000 <= deps.clock.now().getTime()
    )
      return null;
    const p = payload as unknown as OAuthClaims;
    if (
      typeof p.state !== 'string' ||
      typeof p.nonce !== 'string' ||
      typeof p.codeVerifier !== 'string' ||
      typeof p.next !== 'string' ||
      !['login', 'signup', 'link'].includes(p.intent)
    )
      return null;
    return {
      provider,
      intent: p.intent,
      next: safeNext(p.next),
      state: p.state,
      nonce: p.nonce,
      codeVerifier: p.codeVerifier,
      startPage: startPageFor(p.intent, safeNext(p.next)),
      ...(p.nextExplicit === true ? { nextExplicit: true } : {}),
      ...(typeof p.sub === 'string' ? { sub: p.sub } : {}),
    };
  } catch {
    return null;
  }
}

/** The verified `gx_oauth` cookie when it is a GitHub sign-in one; null otherwise. */
export async function readGitHubOAuthCookie(
  deps: Deps,
  cookie: string | undefined,
): Promise<OAuthClaims | null> {
  return cookie ? verifyOAuthCookie(deps, cookie, 'github') : null;
}

/** `next` and the start page of a cookie without trusting it, so an expired one still lands right. */
function peekOAuthCookie(
  token: string | undefined,
): { next: string; startPage: StartPage } | null {
  try {
    const part = token?.split('.')[1];
    if (!part) return null;
    const payload = JSON.parse(
      Buffer.from(part, 'base64url').toString('utf8'),
    ) as { intent?: unknown; next?: unknown };
    const intent = AUTH_INTENTS.find((i) => i === payload.intent);
    if (!intent) return null;
    const next = safeNext(
      typeof payload.next === 'string' ? payload.next : undefined,
    );
    return { next, startPage: startPageFor(intent, next) };
  } catch {
    return null;
  }
}
const AUTH_INTENTS: AuthIntent[] = ['login', 'signup', 'link'];

export function setOAuthCookie(
  deps: Pick<Deps, 'config'>,
  reply: FastifyReply,
  value: string,
): void {
  reply.setCookie(OAUTH_COOKIE, value, {
    httpOnly: true,
    sameSite: 'lax',
    path: OAUTH_COOKIE_PATH,
    secure: deps.config.NODE_ENV !== 'development',
    maxAge: OAUTH_TTL_SECONDS,
  });
}

export function clearOAuthCookie(reply: FastifyReply): void {
  reply.clearCookie(OAUTH_COOKIE, { path: OAUTH_COOKIE_PATH });
}

/* ---------------- Redirects ---------------- */

/** Where the browser lands after a failed sign-in: its start page with `?auth_error=`. */
export function errorRedirect(
  deps: Pick<Deps, 'config'>,
  where: { startPage: StartPage; next: string } | null,
  code: AuthErrorCode,
  provider: AuthProvider,
): string {
  const base = appUrl(deps);
  const query = `auth_error=${code}&provider=${provider}`;
  const next = where ? safeNext(where.next) : DEFAULT_NEXT;
  const nextParam =
    next !== DEFAULT_NEXT ? `&next=${encodeURIComponent(next)}` : '';
  switch (where?.startPage) {
    case 'settings':
      return `${base}/settings?${query}#sign-in-methods`;
    case 'connect': {
      const uid = /^\/connect\/([^/?#]+)/.exec(next)?.[1];
      if (uid) return `${base}/connect/${uid}?${query}`;
      return `${base}/login?${query}${nextParam}`;
    }
    case 'signup':
      return `${base}/signup?${query}${nextParam}`;
    default:
      return `${base}/login?${query}${nextParam}`;
  }
}

/**
 * The route `errorHandler` of the provider buttons (`…/start`, `/github/connect`). The browser
 * itself opens these links, so an error the user can act on goes back to a page as
 * `auth_error`; as JSON it would be all they see.
 */
export function startErrorHandler(
  deps: Pick<Deps, 'config'>,
  provider: AuthProvider,
  from: (req: FastifyRequest) => { startPage: StartPage; next: string },
) {
  return (error: unknown, req: FastifyRequest, reply: FastifyReply): void => {
    const { startPage, next } = from(req);
    const redirect = (code: AuthErrorCode, page: StartPage): void =>
      void reply.redirect(
        errorRedirect(deps, { startPage: page, next }, code, provider),
        302,
      );
    if ((error as { statusCode?: number }).statusCode === 429)
      return redirect('rate_limited', startPage);
    if (error instanceof AppError && error.code === 'not_logged_in')
      return redirect('logged_out', 'login');
    if (error instanceof AppError && error.code === 'account_suspended')
      return redirect('suspended', 'login');
    errorHandler(error, req, reply);
  };
}

/* ---------------- Users: find, claim, create (reused by GitHub) ---------------- */

export async function findUserByEmail(
  tx: Tx,
  email: string,
): Promise<UserRow | undefined> {
  const [user] = await tx
    .select()
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  return user;
}

/**
 * The provider vouches for the user's email. When the account's own email was never verified,
 * whoever signed up with it may not be the owner: drop the password, end every session, verify
 * the email and disconnect the apps (the pre-hijack rule).
 */
export async function claimForVerifiedEmail(
  deps: Deps,
  tx: Tx,
  user: Pick<UserRow, 'id' | 'emailVerifiedAt'>,
): Promise<void> {
  if (user.emailVerifiedAt) return;
  const now = deps.clock.now();
  await tx
    .update(users)
    .set({ passwordHash: null, sessionsValidAfter: now, updatedAt: now })
    .where(eq(users.id, user.id));
  await markEmailVerified(deps, tx, user.id, now);
  await disconnectAllApps(tx, user.id);
}

export async function createProviderUser(
  deps: Deps,
  tx: Tx,
  email: string,
  opts: { verified: boolean },
): Promise<UserRow> {
  const now = deps.clock.now();
  const [user] = await tx
    .insert(users)
    .values({
      email,
      passwordHash: null,
      emailVerifiedAt: opts.verified ? now : null,
      approval: initialApproval(deps.config, email),
      termsAcceptedAt: now,
      termsVersion: TERMS_VERSION,
      sessionsValidAfter: now,
      timezone: null,
    })
    .returning();
  if (opts.verified && user!.approval === 'pending' && approvalRequired(deps.config))
    await queueSignupReview(deps, tx, user!);
  return user!;
}

/* ---------------- Google ---------------- */

export async function startGoogle(
  deps: Deps,
  input: {
    intent: AuthIntent;
    next?: string;
    sessionUserId?: string;
    fakeIdentity?: Partial<GoogleIdentity>;
  },
): Promise<{ url: string; cookie: string }> {
  const next = safeNext(input.next);
  const claims: OAuthClaims = {
    provider: 'google',
    intent: input.intent,
    next,
    state: randomToken(),
    nonce: randomToken(),
    codeVerifier: randomToken(),
    startPage: startPageFor(input.intent, next),
    ...(input.sessionUserId ? { sub: input.sessionUserId } : {}),
  };
  const codeChallenge = createHash('sha256')
    .update(claims.codeVerifier)
    .digest('base64url');
  const url = deps.google.authorizeUrl({
    state: claims.state,
    nonce: claims.nonce,
    codeChallenge,
    ...(input.fakeIdentity ? { fakeIdentity: input.fakeIdentity } : {}),
  });
  return { url, cookie: await signOAuthCookie(deps, claims) };
}

export interface FinishResult {
  redirect: string;
  /** Log this user in (a new `gx_session`). */
  sessionUserId?: string;
}

type Outcome =
  | { kind: 'user'; user: UserRow }
  | { kind: 'linked' }
  | { kind: 'error'; code: AuthErrorCode };

/**
 * The browser is back from Google. Always answers with a redirect; every failure becomes an
 * `auth_error` on the start page, and only the error code is logged.
 */
export async function finishGoogle(
  deps: Deps,
  input: {
    query: { code?: string; state?: string; error?: string };
    cookie: string | undefined;
    now: Date;
  },
): Promise<FinishResult> {
  const { query, cookie } = input;
  const fail = (
    code: AuthErrorCode,
    where: { startPage: StartPage; next: string } | null,
  ): FinishResult => ({
    redirect: errorRedirect(deps, where, code, 'google'),
  });

  const claims = cookie ? await verifyOAuthCookie(deps, cookie, 'google') : null;
  if (!claims || !query.state || claims.state !== query.state)
    return fail('expired', claims ?? peekOAuthCookie(cookie));
  const where = { startPage: claims.startPage, next: claims.next };

  if (query.error)
    return fail(
      query.error === 'access_denied' ? 'cancelled' : 'provider_unavailable',
      where,
    );
  if (!query.code) return fail('expired', where);

  let identity;
  try {
    identity = await deps.google.exchangeCode({
      code: query.code,
      codeVerifier: claims.codeVerifier,
      nonce: claims.nonce,
    });
  } catch (err) {
    const code = err instanceof AppError ? err.code : 'unknown';
    deps.logger.warn({ code }, 'google oauth exchange failed');
    return fail(
      code === 'google_oauth_failed' ? 'expired' : 'provider_unavailable',
      where,
    );
  }

  let outcome: Outcome | undefined;
  for (let attempt = 0; attempt < 2 && !outcome; attempt++) {
    try {
      outcome = await withTx(deps.db, (tx) =>
        resolveGoogleUser(deps, tx, claims, identity),
      );
    } catch (err) {
      if (!isUniqueViolation(err)) {
        deps.logger.warn(
          { code: (err as { code?: string }).code ?? 'unknown' },
          'google sign-in failed',
        );
        return fail('provider_unavailable', where);
      }
      // Link: someone took the sub in between. Sign-in: a parallel callback created the user.
      if (claims.intent === 'link') return fail('google_linked_elsewhere', where);
    }
  }
  if (!outcome) return fail('provider_unavailable', where);

  if (outcome.kind === 'error') return fail(outcome.code, where);
  if (outcome.kind === 'linked')
    return { redirect: `${appUrl(deps)}/settings?auth_linked=google#sign-in-methods` };
  return {
    redirect: `${appUrl(deps)}${claims.next}`,
    sessionUserId: outcome.user.id,
  };
}

async function hasGoogle(tx: Tx, userId: string): Promise<boolean> {
  const [linked] = await tx
    .select({ id: userIdentities.id })
    .from(userIdentities)
    .where(
      and(
        eq(userIdentities.userId, userId),
        eq(userIdentities.provider, 'google'),
      ),
    )
    .limit(1);
  return linked !== undefined;
}

async function resolveGoogleUser(
  deps: Deps,
  tx: Tx,
  claims: OAuthClaims,
  identity: { subject: string; email: string; emailVerified: boolean },
): Promise<Outcome> {
  const email = identity.email.trim();
  const [existing] = await tx
    .select({ identity: userIdentities, user: users })
    .from(userIdentities)
    .innerJoin(users, eq(users.id, userIdentities.userId))
    .where(
      and(
        eq(userIdentities.provider, 'google'),
        eq(userIdentities.subject, identity.subject),
      ),
    )
    .limit(1);

  if (claims.intent === 'link') {
    if (!claims.sub) return { kind: 'error', code: 'expired' };
    if (existing) {
      return existing.user.id === claims.sub
        ? { kind: 'linked' }
        : { kind: 'error', code: 'google_linked_elsewhere' };
    }
    // One Google account per user: the linked one stays until the user unlinks it.
    if (await hasGoogle(tx, claims.sub))
      return { kind: 'error', code: 'google_already_linked' };
    await tx.insert(userIdentities).values({
      userId: claims.sub,
      provider: 'google',
      subject: identity.subject,
      email,
    });
    return { kind: 'linked' };
  }

  // `users.email` is never touched for a known identity.
  if (existing) return suspendedOr(existing.user);

  // Only verified Google emails count (the PRD expects no others). Without a match we would
  // create an unverified account the user can't prove they own, so refuse and create nothing.
  if (!identity.emailVerified) return { kind: 'error', code: 'provider_unavailable' };

  const match = await findUserByEmail(tx, email);
  if (match) {
    if (match.suspendedAt) return { kind: 'error', code: 'suspended' };
    if (await hasGoogle(tx, match.id))
      return { kind: 'error', code: 'google_email_conflict' };
    await tx.insert(userIdentities).values({
      userId: match.id,
      provider: 'google',
      subject: identity.subject,
      email,
    });
    await claimForVerifiedEmail(deps, tx, match);
    return { kind: 'user', user: match };
  }

  const user = await createProviderUser(deps, tx, email, { verified: true });
  await tx.insert(userIdentities).values({
    userId: user.id,
    provider: 'google',
    subject: identity.subject,
    email,
  });
  return { kind: 'user', user };
}

const suspendedOr = (user: UserRow): Outcome =>
  user.suspendedAt
    ? { kind: 'error', code: 'suspended' }
    : { kind: 'user', user };

/* ---------------- GitHub ---------------- */

export const PENDING_SIGNUP_COOKIE = 'gx_pending_signup';
export const PENDING_SIGNUP_TTL_SECONDS = 15 * 60;
const PENDING_SIGNUP_PURPOSE = 'github_pending_signup';

/** A GitHub sign-in that has no verified email yet: what task 7's email step needs to finish it. */
export interface PendingSignup {
  githubUserId: number;
  login: string;
  scopes: string[];
  /** The GitHub token, encrypted with `deps.crypto`, base64. */
  tokenCiphertext: string;
  keyVersion: number;
}

export async function signPendingSignup(
  deps: Pick<Deps, 'config' | 'clock'>,
  pending: PendingSignup,
): Promise<string> {
  const iat = Math.floor(deps.clock.now().getTime() / 1000);
  return new SignJWT({ ...pending, purpose: PENDING_SIGNUP_PURPOSE })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt(iat)
    .setExpirationTime(iat + PENDING_SIGNUP_TTL_SECONDS)
    .sign(cookieKey(deps));
}

export async function verifyPendingSignup(
  deps: Pick<Deps, 'config' | 'clock'>,
  token: string | undefined,
): Promise<PendingSignup | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, cookieKey(deps), {
      algorithms: ['HS256'],
      currentDate: deps.clock.now(),
    });
    const p = payload as Record<string, unknown>;
    if (
      p.purpose !== PENDING_SIGNUP_PURPOSE ||
      typeof p.githubUserId !== 'number' ||
      typeof p.login !== 'string' ||
      !Array.isArray(p.scopes) ||
      !p.scopes.every((x) => typeof x === 'string') ||
      typeof p.tokenCiphertext !== 'string' ||
      typeof p.keyVersion !== 'number'
    )
      return null;
    return {
      githubUserId: p.githubUserId,
      login: p.login,
      scopes: p.scopes as string[],
      tokenCiphertext: p.tokenCiphertext,
      keyVersion: p.keyVersion,
    };
  } catch {
    return null;
  }
}

export function setPendingSignupCookie(
  deps: Pick<Deps, 'config'>,
  reply: FastifyReply,
  value: string,
): void {
  reply.setCookie(PENDING_SIGNUP_COOKIE, value, {
    httpOnly: true,
    sameSite: 'lax',
    path: OAUTH_COOKIE_PATH,
    secure: deps.config.NODE_ENV !== 'development',
    maxAge: PENDING_SIGNUP_TTL_SECONDS,
  });
}

export function clearPendingSignupCookie(reply: FastifyReply): void {
  reply.clearCookie(PENDING_SIGNUP_COOKIE, { path: OAUTH_COOKIE_PATH });
}

export async function startGitHub(
  deps: Deps,
  input: { intent: 'login' | 'signup'; next?: string },
): Promise<{ url: string; cookie: string }> {
  const next = safeNext(input.next);
  const claims: OAuthClaims = {
    provider: 'github',
    intent: input.intent,
    next,
    state: randomToken(),
    // GitHub's flow has no nonce or PKCE; the claim keeps the shape.
    nonce: '',
    codeVerifier: '',
    startPage: startPageFor(input.intent, next),
    ...(input.next !== undefined && next === input.next
      ? { nextExplicit: true }
      : {}),
  };
  return {
    url: deps.github.signInAuthorizeUrl(claims.state),
    cookie: await signOAuthCookie(deps, claims),
  };
}

export interface GitHubFinishResult extends FinishResult {
  /** Set a `gx_pending_signup` cookie with this value. */
  pendingSignupCookie?: string;
}

type GitHubOutcome =
  | { kind: 'user'; user: UserRow; created: boolean }
  | { kind: 'pending' }
  | { kind: 'error'; code: AuthErrorCode };

type GitHubEmail = { email: string; primary: boolean; verified: boolean };

/**
 * The browser is back from GitHub on `/github/callback` with a verified `gx_oauth` cookie for
 * GitHub (`claims`, or null when the cookie is missing or doesn't verify: then the answer is
 * `expired`). Always answers with a redirect; only error codes are logged, never the token.
 */
export async function finishGitHubSignIn(
  deps: Deps,
  input: {
    query: { code?: string; state?: string; error?: string };
    cookie: string | undefined;
    claims: OAuthClaims | null;
    now: Date;
  },
): Promise<GitHubFinishResult> {
  const { query, claims } = input;
  const fail = (
    code: AuthErrorCode,
    where: { startPage: StartPage; next: string } | null,
  ): GitHubFinishResult => ({
    redirect: errorRedirect(deps, where, code, 'github'),
  });

  if (!claims || !query.state || claims.state !== query.state)
    return fail('expired', claims ?? peekOAuthCookie(input.cookie));
  const where = { startPage: claims.startPage, next: claims.next };

  if (query.error)
    return fail(
      query.error === 'access_denied' ? 'cancelled' : 'provider_unavailable',
      where,
    );
  if (!query.code) return fail('expired', where);

  let token: string;
  let scopes: string[];
  let ghUser: { id: number; login: string };
  try {
    ({ token, scopes } = await deps.github.exchangeCode(query.code));
    ghUser = await deps.github.getUser(token);
  } catch (err) {
    const code = err instanceof AppError ? err.code : 'unknown';
    deps.logger.warn({ code }, 'github sign-in exchange failed');
    return fail(
      code === 'github_oauth_failed' ? 'expired' : 'provider_unavailable',
      where,
    );
  }

  // Emails are only needed for a GitHub account we don't know yet.
  let emails: GitHubEmail[] | null = null;
  try {
    const [known] = await deps.db
      .select({ id: githubConnections.id })
      .from(githubConnections)
      .where(eq(githubConnections.githubUserId, ghUser.id))
      .limit(1);
    if (!known) emails = await deps.github.listEmails(token);
  } catch (err) {
    deps.logger.warn(
      { code: err instanceof AppError ? err.code : 'unknown' },
      'github sign-in emails failed',
    );
    return fail('provider_unavailable', where);
  }

  const now = input.now;
  let outcome: GitHubOutcome | undefined;
  for (let attempt = 0; attempt < 2 && !outcome; attempt++) {
    try {
      outcome = await withTx(deps.db, (tx) =>
        resolveGitHubUser(deps, tx, { ghUser, token, scopes, emails, now }),
      );
    } catch (err) {
      if (!isUniqueViolation(err)) {
        deps.logger.warn(
          { code: (err as { code?: string }).code ?? 'unknown' },
          'github sign-in failed',
        );
        return fail('provider_unavailable', where);
      }
      // A parallel callback created the user or took the GitHub id: look again.
    }
  }
  if (!outcome) return fail('provider_unavailable', where);

  if (outcome.kind === 'error') return fail(outcome.code, where);
  if (outcome.kind === 'pending') {
    const { ciphertext, keyVersion } = deps.crypto.encrypt(token);
    return {
      redirect: `${appUrl(deps)}/signup/email`,
      pendingSignupCookie: await signPendingSignup(deps, {
        githubUserId: ghUser.id,
        login: ghUser.login,
        scopes,
        tokenCiphertext: ciphertext.toString('base64'),
        keyVersion,
      }),
    };
  }
  const next = claims.nextExplicit
    ? claims.next
    : outcome.created
      ? '/onboarding'
      : DEFAULT_NEXT;
  return {
    redirect: `${appUrl(deps)}${next}`,
    sessionUserId: outcome.user.id,
  };
}

async function resolveGitHubUser(
  deps: Deps,
  tx: Tx,
  input: {
    ghUser: { id: number; login: string };
    token: string;
    scopes: string[];
    emails: GitHubEmail[] | null;
    now: Date;
  },
): Promise<GitHubOutcome> {
  const { ghUser, token, scopes, emails, now } = input;
  const save = (userId: string) =>
    saveConnection(deps, tx, userId, { ghUser, token, scopes, now });

  const [known] = await tx
    .select({ user: users })
    .from(githubConnections)
    .innerJoin(users, eq(users.id, githubConnections.userId))
    .where(eq(githubConnections.githubUserId, ghUser.id))
    .limit(1);
  if (known) {
    if (known.user.suspendedAt) return { kind: 'error', code: 'suspended' };
    await save(known.user.id);
    return { kind: 'user', user: known.user, created: false };
  }
  // The connection vanished between the lookup and now: let the caller start over.
  if (!emails) return { kind: 'error', code: 'provider_unavailable' };

  const verified = emails.filter((e) => e.verified);
  const chosen = (verified.find((e) => e.primary) ?? verified[0])?.email.trim();
  if (!chosen) return { kind: 'pending' };

  const match = await findUserByEmail(tx, chosen);
  if (match) {
    if (match.suspendedAt) return { kind: 'error', code: 'suspended' };
    const [theirs] = await tx
      .select({ githubUserId: githubConnections.githubUserId })
      .from(githubConnections)
      .where(eq(githubConnections.userId, match.id))
      .limit(1);
    if (theirs && theirs.githubUserId !== ghUser.id)
      return { kind: 'error', code: 'github_email_conflict' };
    await save(match.id);
    await claimForVerifiedEmail(deps, tx, match);
    return { kind: 'user', user: match, created: false };
  }

  const user = await createProviderUser(deps, tx, chosen, { verified: true });
  await save(user.id);
  return { kind: 'user', user, created: true };
}

const pendingLinkInvalid = () =>
  new AppError(
    400,
    'link_invalid',
    'This sign-up expired. Continue with GitHub again.',
  );

/**
 * Finishes a GitHub sign-up whose account has no verified email: creates the user with the
 * chosen email (unverified, no password), connects GitHub from the pending cookie, grants the
 * trial and queues the verification link.
 */
export async function finishGitHubSignupWithEmail(
  deps: Deps,
  input: { cookie: string | undefined; email: string },
): Promise<UserRow> {
  const pending = await verifyPendingSignup(deps, input.cookie);
  if (!pending) throw pendingLinkInvalid();
  const email = input.email.trim();
  try {
    return await withTx(deps.db, async (tx) => {
      if (await findUserByEmail(tx, email))
        throw new AppError(
          409,
          'email_taken',
          'That email is already registered. Log in, then connect GitHub in Settings.',
        );
      const [taken] = await tx
        .select({ id: githubConnections.id })
        .from(githubConnections)
        .where(eq(githubConnections.githubUserId, pending.githubUserId))
        .limit(1);
      if (taken) throw pendingLinkInvalid();
      const user = await createProviderUser(deps, tx, email, {
        verified: false,
      });
      const token = deps.crypto.decrypt(
        Buffer.from(pending.tokenCiphertext, 'base64'),
        pending.keyVersion,
      );
      await saveConnection(deps, tx, user.id, {
        ghUser: { id: pending.githubUserId, login: pending.login },
        token,
        scopes: pending.scopes,
        now: deps.clock.now(),
      });
      await queueVerifyEmail(deps, tx, user);
      return user;
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      const [taken] = await deps.db
        .select({ id: githubConnections.id })
        .from(githubConnections)
        .where(eq(githubConnections.githubUserId, pending.githubUserId))
        .limit(1);
      if (taken) throw pendingLinkInvalid();
      throw new AppError(
        409,
        'email_taken',
        'That email is already registered. Log in, then connect GitHub in Settings.',
      );
    }
    throw err;
  }
}
