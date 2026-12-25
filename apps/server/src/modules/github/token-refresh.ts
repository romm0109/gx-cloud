import { githubConnections, withTx } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import {
  currentGitToken,
  gitTokenInUse,
  replaceGitToken,
  unpackGitToken,
} from '../../lib/git-token.js';
import { handleGitHubRevoked, isGitHubAuthError } from './revocation.js';
import { githubRevoked, type TokenRefresher } from './service.js';

/** A token with less than this left is replaced before it's used. */
export const REFRESH_BEFORE_MS = 30 * 60_000;
/** With less than this left it's replaced even while a git transfer uses it. */
export const REFRESH_ANYWAY_MS = 5 * 60_000;

type RefreshDeps = Pick<
  Deps,
  'db' | 'crypto' | 'github' | 'clock' | 'jobs' | 'logger' | 'config'
>;

/**
 * Keeps GitLab's two-hour tokens alive (`getGitHubToken`). One refresh per user at a time: a refresh
 * token works once. It writes through `deps.db`, never a caller's transaction, because a rollback
 * would lose the only token GitLab still accepts.
 */
export function createTokenRefresher(deps: RefreshDeps): TokenRefresher {
  const running = new Map<string, Promise<string>>();
  const left = (token: string) =>
    (unpackGitToken(token).expiresAt ?? Infinity) - deps.clock.now().getTime();
  const fresh = (token: string) =>
    left(token) > REFRESH_BEFORE_MS ||
    (gitTokenInUse(token) && left(token) > REFRESH_ANYWAY_MS);

  const refresh = async (userId: string, old: string): Promise<string> => {
    let next: string;
    try {
      next = await deps.github.refreshToken!(old);
    } catch (err) {
      if (isGitHubAuthError(err)) {
        await withTx(deps.db, (tx) => handleGitHubRevoked(tx, deps, userId));
        throw githubRevoked();
      }
      // GitLab doesn't answer: the old token still works for a while.
      if (left(old) > 0) return old;
      throw err;
    }
    const { ciphertext, keyVersion } = deps.crypto.encrypt(next);
    await deps.db
      .update(githubConnections)
      .set({
        ciphertext,
        encryptionKeyVersion: keyVersion,
        updatedAt: deps.clock.now(),
      })
      .where(eq(githubConnections.userId, userId));
    replaceGitToken(old, next);
    return next;
  };

  return (userId, stored) => {
    const token = currentGitToken(stored);
    if (fresh(token)) return Promise.resolve(token);
    const pending = running.get(userId);
    if (pending) return pending;
    const p = refresh(userId, token).finally(() => running.delete(userId));
    running.set(userId, p);
    return p;
  };
}
