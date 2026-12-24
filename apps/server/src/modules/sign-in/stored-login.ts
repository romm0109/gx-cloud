import type { Config } from '../../config.js';

type RunAccess = { provider: string; accessMode: string };

/**
 * A Claude subscription run on a server with `CLAUDE_CODE_OAUTH_TOKEN` (local development only):
 * its main sandbox gets that login, so the run skips the sign-in.
 */
export const usesStoredLogin = (
  run: RunAccess,
  config: Pick<Config, 'CLAUDE_CODE_OAUTH_TOKEN'>,
): boolean =>
  run.provider === 'claude' &&
  run.accessMode === 'subscription' &&
  Boolean(config.CLAUDE_CODE_OAUTH_TOKEN);

/** Whether the run must sign in before it works: a subscription run without a stored login. */
export const needsSignIn = (
  run: RunAccess,
  config: Pick<Config, 'CLAUDE_CODE_OAUTH_TOKEN'>,
): boolean => run.accessMode === 'subscription' && !usesStoredLogin(run, config);
