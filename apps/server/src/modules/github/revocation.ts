import {
  githubConnections,
  repos,
  withTx,
  type Tx,
} from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { GitHubTokenRevokedError } from '../../providers/github/types.js';
import { notify } from '../notifications/service.js';
import { getGitHubToken, githubRevoked } from './service.js';

/**
 * GitHub revocation (PRD 7.2, run-retry PRD §7.10). It's detected in three places: a GitHub call
 * that fails with 401, the daily `check_github_access` job, and a run start. Each one calls
 * `handleGitHubRevoked`: the connection shows `revoked` and the user is notified. No run ends:
 * publishing waits for GitHub (`prs/github-hold.ts`), and reconnecting publishes what waits.
 */

/** How many connections `checkGitHubAccess` checks at once. */
const CHECK_CONCURRENCY = 5;

export const GITHUB_REVOKED_NOTIFICATION =
  'GitHub access was revoked. Reconnect GitHub so your runs can open their pull requests.';

export const isGitHubAuthError = (err: unknown): boolean =>
  err instanceof GitHubTokenRevokedError ||
  (err as { status?: unknown } | null)?.status === 401;

/**
 * Marks the user's connection `revoked` and notifies them (`github_needed`, at most once per UTC
 * day). Ends no run. Does nothing when the user has no connection. Publishing passes
 * `notify: false`: its run sends its own `github_needed` once it waits for GitHub
 * (`holdRunForGitHub`).
 */
export async function handleGitHubRevoked(
  tx: Tx,
  deps: Pick<Deps, 'jobs' | 'clock' | 'logger' | 'config'>,
  userId: string,
  opts: { notify?: boolean } = {},
): Promise<void> {
  const [conn] = await tx
    .select({ id: githubConnections.id, status: githubConnections.status })
    .from(githubConnections)
    .where(eq(githubConnections.userId, userId))
    .for('update');
  if (!conn) return;
  const now = deps.clock.now();
  if (conn.status !== 'revoked') {
    await tx
      .update(githubConnections)
      .set({ status: 'revoked', updatedAt: now })
      .where(eq(githubConnections.id, conn.id));
    deps.logger.info({ userId }, 'github token revoked');
  }
  if (opts.notify === false) return;
  await notify(tx, deps, {
    userId,
    kind: 'github_needed',
    dedupeKey: `github_revoked:${userId}:${now.toISOString().slice(0, 10)}`,
    text: GITHUB_REVOKED_NOTIFICATION,
    href: '/settings#github',
  });
}

/**
 * Runs fn with the user's token. A GitHub 401 calls `handleGitHubRevoked` and throws
 * `409 github_revoked`.
 */
export async function withGitHub<T>(
  deps: Deps,
  userId: string,
  fn: (token: string) => Promise<T>,
): Promise<T> {
  const token = await getGitHubToken(deps.db, userId, deps.crypto);
  try {
    return await fn(token);
  } catch (err) {
    if (!isGitHubAuthError(err)) throw err;
    await withTx(deps.db, (tx) => handleGitHubRevoked(tx, deps, userId));
    throw githubRevoked();
  }
}

/**
 * Whether the user's GitHub connection can't be used: revoked, or gone because the user
 * disconnected GitHub (no sandbox can download the run's repos then). Reconnecting brings both back.
 */
export async function githubRevokedFor(
  tx: Tx,
  userId: string,
): Promise<boolean> {
  const [conn] = await tx
    .select({ status: githubConnections.status })
    .from(githubConnections)
    .where(eq(githubConnections.userId, userId))
    .limit(1);
  return conn?.status !== 'active';
}

type ConnectionRow = typeof githubConnections.$inferSelect;

/** Checks one connection's token, then refreshes each of the user's repos. */
async function checkConnection(deps: Deps, conn: ConnectionRow): Promise<void> {
  const token = deps.crypto.decrypt(conn.ciphertext, conn.encryptionKeyVersion);
  const revoke = () =>
    withTx(deps.db, (tx) => handleGitHubRevoked(tx, deps, conn.userId));

  if ((await deps.github.checkToken(token)) === 'revoked') return revoke();

  try {
    const now = deps.clock.now();
    const user = await deps.github.getUser(token);
    await deps.db
      .update(githubConnections)
      .set({
        lastCheckedAt: now,
        updatedAt: now,
        ...(user.login !== conn.githubLogin ? { githubLogin: user.login } : {}),
      })
      .where(eq(githubConnections.id, conn.id));

    const rows = await deps.db
      .select()
      .from(repos)
      .where(eq(repos.userId, conn.userId));
    for (const repo of rows) {
      const gh = await deps.github.getRepo(token, repo.fullName);
      const status = !gh ? 'not_found' : gh.canPush ? 'active' : 'no_access';
      const at = deps.clock.now();
      await deps.db
        .update(repos)
        .set({
          status,
          lastCheckedAt: at,
          updatedAt: at,
          ...(gh && gh.fullName !== repo.fullName
            ? { fullName: gh.fullName }
            : {}),
        })
        .where(eq(repos.id, repo.id));
    }
  } catch (err) {
    if (isGitHubAuthError(err)) return revoke();
    throw err;
  }
}

/**
 * The daily check (`check_github_access`): every `active` connection, 5 at a time. A failure
 * for one user is logged and doesn't stop the others.
 */
export async function checkGitHubAccess(
  deps: Deps,
): Promise<{ checked: number; failed: number }> {
  const conns = await deps.db
    .select()
    .from(githubConnections)
    .where(eq(githubConnections.status, 'active'));
  let next = 0;
  let failed = 0;
  const worker = async () => {
    while (next < conns.length) {
      const conn = conns[next++]!;
      try {
        await checkConnection(deps, conn);
      } catch (err) {
        failed++;
        deps.logger.warn(
          { err, userId: conn.userId },
          'check_github_access: check failed',
        );
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CHECK_CONCURRENCY, conns.length) }, worker),
  );
  return { checked: conns.length, failed };
}
