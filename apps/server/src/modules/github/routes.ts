import {
  GitHubReturnTo,
  type GitHubConnectionDto,
} from '@graph-execution-cloud/contracts';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../../deps.js';
import { requireUser, type UserRow } from '../../lib/auth.js';
import {
  disconnect,
  finishConnect,
  getConnection,
  startConnect,
  verifyState,
} from './service.js';
import {
  clearOAuthCookie,
  finishGitHubSignIn,
  OAUTH_COOKIE,
  readGitHubOAuthCookie,
  setPendingSignupCookie,
  startErrorHandler,
} from '../auth/providers.js';
import { issueSession } from '../../lib/session.js';

const ConnectQuery = z.object({ returnTo: GitHubReturnTo.default('settings') });

const CallbackQuery = z.object({
  code: z.string().max(512).optional(),
  state: z.string().max(4096).optional(),
  error: z.string().max(128).optional(),
});

export const githubRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.get(
    '/github/connect',
    {
      errorHandler: startErrorHandler(deps, 'github', (req) => ({
        startPage: 'settings',
        next: `/${ConnectQuery.safeParse(req.query).data?.returnTo ?? 'settings'}`,
      })),
    },
    async (req, reply) => {
      const user = await requireUser(req, reply);
      const { returnTo } = ConnectQuery.parse(req.query);
      return reply.redirect(await startConnect(deps, user.id, returnTo), 302);
    },
  );

  // A browser redirect from GitHub: answers with redirects only, never JSON.
  app.get('/github/callback', async (req, reply) => {
    const parsedQuery = CallbackQuery.safeParse(req.query);
    const signInQuery = parsedQuery.success ? parsedQuery.data : {};
    // A GitHub sign-in cookie (`gx_oauth`) takes the callback when its state matches. When it
    // doesn't match and the query state isn't a valid connect state either, it is a sign-in
    // that went wrong (tampered or foreign state): answer `expired`. A valid connect state
    // always keeps the Settings flow below, whatever stale sign-in cookie is lying around.
    const oauthCookie = req.cookies?.[OAUTH_COOKIE];
    const signIn = await readGitHubOAuthCookie(deps, oauthCookie);
    if (
      signIn &&
      (signIn.state === signInQuery.state ||
        !(signInQuery.state && (await verifyState(deps, signInQuery.state))))
    ) {
      clearOAuthCookie(reply);
      try {
        const result = await finishGitHubSignIn(deps, {
          query: signInQuery,
          cookie: oauthCookie,
          claims: signIn,
          now: deps.clock.now(),
        });
        if (result.sessionUserId)
          await issueSession(deps, reply, result.sessionUserId);
        if (result.pendingSignupCookie)
          setPendingSignupCookie(deps, reply, result.pendingSignupCookie);
        return reply.redirect(result.redirect, 302);
      } catch (err) {
        deps.logger.warn(
          { code: (err as { code?: string }).code ?? 'unknown' },
          'github sign-in callback failed',
        );
        return reply.redirect(
          `${deps.config.APP_URL.replace(/\/$/, '')}/login?auth_error=provider_unavailable&provider=github`,
          302,
        );
      }
    }

    let user: UserRow;
    try {
      user = await requireUser(req, reply);
    } catch {
      return reply.redirect(
        `${deps.config.APP_URL.replace(/\/$/, '')}/login`,
        302,
      );
    }
    const target = await finishConnect(deps, {
      ...signInQuery,
      sessionUserId: user.id,
    });
    return reply.redirect(target, 302);
  });

  app.get(
    '/github/connection',
    async (req, reply): Promise<GitHubConnectionDto> => {
      const user = await requireUser(req, reply);
      return getConnection(deps.db, user.id);
    },
  );

  app.delete('/github/connection', async (req, reply) => {
    const user = await requireUser(req, reply);
    await disconnect(deps, user.id);
    return reply.code(204).send();
  });
};
