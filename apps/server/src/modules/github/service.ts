import {
  GITHUB_SCOPES,
  type GitHubConnectionDto,
  type GitHubErrorCode,
  type GitHubReturnTo,
} from '@graph-execution-cloud/contracts';
import {
  githubConnections,
  runs,
  trialClaims,
  type Db,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, eq, ne } from 'drizzle-orm';
import { jwtVerify, SignJWT } from 'jose';
import type { Deps } from '../../deps.js';
import { getProcessCrypto, type Crypto } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { assertCanDisconnectGitHub } from '../auth/identities.js';
import { closeNotifications } from '../notifications/service.js';
import { claimTrial } from '../usage/balance.js';

/**
 * The user's GitHub connection through our classic OAuth App (data model §4).
 * The token is stored encrypted and never leaves the server: not in a response,
 * a redirect, an error or a log line.
 */

type ConnectionRow = typeof githubConnections.$inferSelect;

const STATE_PURPOSE = 'github_oauth';
const STATE_TTL_SECONDS = 10 * 60;

export const githubNotConnected = () =>
  new AppError(
    409,
    'github_not_connected',
    'Connect GitHub in Settings › GitHub first.',
  );
export const githubRevoked = () =>
  new AppError(
    409,
    'github_revoked',
    'GitHub access was revoked. Reconnect GitHub in Settings › GitHub.',
  );

function stateKey(deps: Pick<Deps, 'config'>): Uint8Array {
  return new TextEncoder().encode(deps.config.JWT_SECRET);
}

async function signState(
  deps: Deps,
  userId: string,
  returnTo: GitHubReturnTo,
): Promise<string> {
  const iat = Math.floor(deps.clock.now().getTime() / 1000);
  return new SignJWT({ purpose: STATE_PURPOSE, returnTo })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuedAt(iat)
    .setExpirationTime(iat + STATE_TTL_SECONDS)
    .sign(stateKey(deps));
}

/** The verified state, or null when it's tampered with, expired or for another purpose. */
export async function verifyState(
  deps: Deps,
  state: string,
): Promise<{ sub: string; returnTo: GitHubReturnTo } | null> {
  try {
    const { payload } = await jwtVerify(state, stateKey(deps), {
      algorithms: ['HS256'],
      currentDate: deps.clock.now(),
    });
    if (payload.purpose !== STATE_PURPOSE || typeof payload.sub !== 'string')
      return null;
    if (
      typeof payload.exp !== 'number' ||
      payload.exp * 1000 <= deps.clock.now().getTime()
    )
      return null;
    const returnTo: GitHubReturnTo =
      payload.returnTo === 'onboarding' ? 'onboarding' : 'settings';
    return { sub: payload.sub, returnTo };
  } catch {
    return null;
  }
}

/** Reads `returnTo` from a state without trusting it, so an expired state still lands on the right page. */
function peekReturnTo(state: string | undefined): GitHubReturnTo {
  try {
    const part = state?.split('.')[1];
    if (!part) return 'settings';
    const payload = JSON.parse(
      Buffer.from(part, 'base64url').toString('utf8'),
    ) as { returnTo?: unknown };
    return payload.returnTo === 'onboarding' ? 'onboarding' : 'settings';
  } catch {
    return 'settings';
  }
}

export function returnUrl(
  deps: Pick<Deps, 'config'>,
  returnTo: GitHubReturnTo,
  error?: GitHubErrorCode,
  trial?: 'granted' | 'already_claimed',
): string {
  const app = deps.config.APP_URL.replace(/\/$/, '');
  const params = [
    ...(error ? [`github_error=${error}`] : []),
    ...(trial ? [`github_trial=${trial}`] : []),
  ];
  const query = params.length > 0 ? `?${params.join('&')}` : '';
  return returnTo === 'onboarding'
    ? `${app}/onboarding${query}`
    : `${app}/settings${query}#github`;
}

/** The GitHub authorize URL (scopes `repo read:org workflow`) with a signed state. */
export async function startConnect(
  deps: Deps,
  userId: string,
  returnTo: GitHubReturnTo,
): Promise<string> {
  return deps.github.authorizeUrl(await signState(deps, userId, returnTo));
}

/**
 * Stores the user's GitHub connection (token encrypted), claims the free trial, closes the
 * "Needs you" GitHub items and queues `resume_publishing`. Shared by the Settings connect flow
 * and GitHub sign-in. Returns the trial outcome: `undefined` for a reconnect of the user's own claim.
 */
export async function saveConnection(
  deps: Pick<Deps, 'crypto' | 'jobs' | 'config'>,
  tx: Tx,
  userId: string,
  input: {
    ghUser: { id: number; login: string };
    token: string;
    scopes: string[];
    now: Date;
  },
): Promise<'granted' | 'already_claimed' | undefined> {
  const { ghUser, token, scopes, now } = input;
  const { ciphertext, keyVersion } = deps.crypto.encrypt(token);
  let trial: 'granted' | 'already_claimed' | undefined;
  const values = {
    githubUserId: ghUser.id,
    githubLogin: ghUser.login,
    ciphertext,
    encryptionKeyVersion: keyVersion,
    scopes,
    status: 'active' as const,
    lastCheckedAt: now,
    updatedAt: now,
  };
  await tx
    .insert(githubConnections)
    .values({ userId, createdAt: now, ...values })
    .onConflictDoUpdate({ target: githubConnections.userId, set: values });
  // The free trial, once per GitHub account. A claim of this user's own (a reconnect) says nothing.
  const claimed = await claimTrial(tx, deps, userId, ghUser.id, now);
  if (claimed === 'granted') trial = 'granted';
  else {
    const [claim] = await tx
      .select({ userId: trialClaims.userId })
      .from(trialClaims)
      .where(eq(trialClaims.githubUserId, ghUser.id));
    if (claim?.userId !== userId) trial = 'already_claimed';
  }
  // Reconnected: the user's "Needs you" GitHub items close, but not those of runs held because
  // we lost access to a repo (R4.5): reconnecting doesn't give it back.
  const lostRepoRuns = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(eq(runs.userId, userId), eq(runs.githubHoldReason, 'repo_access_lost')),
    );
  await closeNotifications(tx, {
    userId,
    kinds: ['github_needed'],
    exceptRunIds: lostRepoRuns.map((r) => r.id),
    now,
  });
  // GitHub is back: the runs that wait on it publish by themselves (run-retry PRD §7.10).
  await deps.jobs.add(
    tx,
    'resume_publishing',
    { userId },
    { jobKey: `resume_publishing:${userId}` },
  );
  return trial;
}

/**
 * Handles the OAuth callback and returns where to redirect the browser. Failures come
 * back as a redirect with `github_error`, never as a thrown error.
 */
export async function finishConnect(
  deps: Deps,
  input: {
    code?: string;
    state?: string;
    error?: string;
    sessionUserId: string;
  },
): Promise<string> {
  const verified = input.state ? await verifyState(deps, input.state) : null;
  const returnTo = verified?.returnTo ?? peekReturnTo(input.state);
  if (input.error) {
    return returnUrl(
      deps,
      returnTo,
      input.error === 'access_denied' ? 'denied' : 'github_unavailable',
    );
  }
  if (!verified || verified.sub !== input.sessionUserId || !input.code) {
    return returnUrl(deps, returnTo, 'expired');
  }
  const userId = verified.sub;

  let token: string;
  let scopes: string[];
  let ghUser: { id: number; login: string };
  try {
    ({ token, scopes } = await deps.github.exchangeCode(input.code));
    ghUser = await deps.github.getUser(token);
  } catch (err) {
    // Only the code, never the token or GitHub's answer, goes in the log.
    const code = err instanceof AppError ? err.code : 'unknown';
    deps.logger.warn({ userId, code }, 'github oauth callback failed');
    return returnUrl(
      deps,
      returnTo,
      code === 'github_oauth_failed' ? 'expired' : 'github_unavailable',
    );
  }

  const now = deps.clock.now();
  let trial: 'granted' | 'already_claimed' | undefined;
  const linkedElsewhere = await deps.db
    .transaction(async (tx) => {
      const [other] = await tx
        .select({ id: githubConnections.id })
        .from(githubConnections)
        .where(
          and(
            eq(githubConnections.githubUserId, ghUser.id),
            ne(githubConnections.userId, userId),
          ),
        )
        .limit(1);
      if (other) return true;
      trial = await saveConnection(deps, tx, userId, {
        ghUser,
        token,
        scopes,
        now,
      });
      return false;
    })
    .catch((err: unknown) => {
      // Two accounts racing for the same GitHub id: the unique index decides.
      if (
        (err as { code?: string; cause?: { code?: string } })?.code ===
          '23505' ||
        (err as { cause?: { code?: string } })?.cause?.code === '23505'
      )
        return true;
      throw err;
    });
  if (linkedElsewhere) return returnUrl(deps, returnTo, 'already_linked');
  return returnUrl(deps, returnTo, undefined, trial);
}

async function findRow(
  db: Db | Tx,
  userId: string,
): Promise<ConnectionRow | undefined> {
  const [row] = await db
    .select()
    .from(githubConnections)
    .where(eq(githubConnections.userId, userId))
    .limit(1);
  return row;
}

export async function getConnection(
  db: Db | Tx,
  userId: string,
): Promise<GitHubConnectionDto> {
  const row = await findRow(db, userId);
  if (!row) return { connected: false };
  return {
    connected: true,
    login: row.githubLogin,
    status: row.status,
    scopes: row.scopes,
    missingScopes: GITHUB_SCOPES.filter((s) => !row.scopes.includes(s)),
    connectedAt: row.createdAt.toISOString(),
  };
}

/** Deletes the connection and queues `revoke_github`. No connection is fine too. */
export async function disconnect(deps: Deps, userId: string): Promise<void> {
  await deps.db.transaction(async (tx) => {
    await assertCanDisconnectGitHub(tx, userId);
    const [row] = await tx
      .delete(githubConnections)
      .where(eq(githubConnections.userId, userId))
      .returning();
    if (!row) return;
    await deps.jobs.add(
      tx,
      'revoke_github',
      {
        userId,
        tokenCiphertext: row.ciphertext.toString('base64'),
        keyVersion: row.encryptionKeyVersion,
      },
      { jobKey: `revoke_github:${row.id}` },
    );
  });
}

/** Decrypted token of an active connection. Throws 409 github_not_connected / github_revoked. */
export async function getGitHubToken(
  db: Db | Tx,
  userId: string,
  crypto: Crypto = getProcessCrypto(),
): Promise<string> {
  const row = await findRow(db, userId);
  if (!row) throw githubNotConnected();
  if (row.status !== 'active') throw githubRevoked();
  return crypto.decrypt(row.ciphertext, row.encryptionKeyVersion);
}

/**
 * Whether the user's token can read and push to the repo (`repo_access_lost`, R4.5): the repo
 * lookup answers and reports `permissions.push`. Throws when the user's GitHub isn't connected
 * (an `AppError`), when GitHub rejects the token or doesn't answer.
 */
export async function hasRepoAccess(
  deps: Pick<Deps, 'db' | 'crypto' | 'github'>,
  userId: string,
  fullName: string,
): Promise<boolean> {
  const token = await getGitHubToken(deps.db, userId, deps.crypto);
  const repo = await deps.github.getRepo(token, fullName);
  return repo !== null && repo.canPush;
}
