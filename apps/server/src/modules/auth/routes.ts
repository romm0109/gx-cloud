import type { GoogleIdentity } from '../../providers/google/types.js';
import {
  AuthIntent,
  ChangePasswordBody,
  LogInBody,
  ResendVerificationBody,
  ResetPasswordBody,
  ResetRequestBody,
  SignUpBody,
  SignUpEmailBody,
  SignupReviewBody,
  VerifyEmailBody,
  type AuthMethods,
  type Me,
  type ResendVerificationResponse,
  type ResetRequestResponse,
  type SignUpResponse,
  type SignupReviewResponse,
  type VerifyEmailResponse,
} from '@graph-execution-cloud/contracts';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { gitWebUrl } from '../../config.js';
import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { requireUser } from '../../lib/auth.js';
import { clientIp } from '../../lib/client-ip.js';
import { clearSession, issueSession } from '../../lib/session.js';
import { parse } from '../../lib/validate.js';
import { toMe } from '../account/me.js';
import { unlinkGoogle } from './identities.js';
import {
  clearOAuthCookie,
  clearPendingSignupCookie,
  finishGitHubSignupWithEmail,
  PENDING_SIGNUP_COOKIE,
  errorRedirect,
  finishGoogle,
  OAUTH_COOKIE,
  safeNext,
  setOAuthCookie,
  startErrorHandler,
  startGitHub,
  startGoogle,
  startPageFor,
} from './providers.js';
import {
  changePassword,
  logIn,
  logOutEverywhere,
  requestPasswordReset,
  resendVerification,
  resetPassword,
  reviewSignup,
  signUp,
  verifyEmail,
} from './service.js';

const GoogleStartQuery = z.object({
  intent: AuthIntent.catch('login'),
  next: z.string().max(512).optional().catch(undefined),
});

const GoogleCallbackQuery = z.object({
  code: z.string().max(2048).optional(),
  state: z.string().max(512).optional(),
  error: z.string().max(128).optional(),
});

/** GOOGLE_MODE=fake only: `?fake_sub=&fake_email=&fake_verified=false` picks the identity. */
function fakeIdentityFromQuery(query: unknown): Partial<GoogleIdentity> {
  const q = (query ?? {}) as Record<string, unknown>;
  const out: Partial<GoogleIdentity> = {};
  if (typeof q.fake_sub === 'string' && q.fake_sub) out.subject = q.fake_sub;
  if (typeof q.fake_email === 'string' && q.fake_email)
    out.email = q.fake_email;
  if (q.fake_verified === 'false') out.emailVerified = false;
  return out;
}

export const authRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  const startedFrom = (req: FastifyRequest) => {
    const { intent, next } = GoogleStartQuery.parse(req.query ?? {});
    const safe = safeNext(next);
    return {
      startPage: startPageFor(intent, safe),
      next: intent === 'link' ? '/settings' : safe,
    };
  };

  app.get('/methods', async (): Promise<AuthMethods> => ({
    google: deps.config.GOOGLE_MODE !== 'off',
    github: true,
    gitHost: { kind: deps.config.GIT_HOST, url: gitWebUrl(deps.config) },
    ownModel: deps.config.AI_MODEL ?? null,
  }));

  app.get(
    '/google/start',
    {
      errorHandler: startErrorHandler(deps, 'google', startedFrom),
      config: {
        rateLimit: {
          max: 20,
          timeWindow: '15 minutes',
          keyGenerator: (req) => clientIp(req),
        },
      },
    },
    async (req, reply) => {
      const { intent, next } = GoogleStartQuery.parse(req.query ?? {});
      const user =
        intent === 'link'
          ? await requireUser(req, reply, { allowUnapproved: true })
          : null;
      if (deps.config.GOOGLE_MODE === 'off') {
        const safe = safeNext(next);
        return reply.redirect(
          errorRedirect(
            deps,
            { startPage: startPageFor(intent, safe), next: safe },
            'provider_unavailable',
            'google',
          ),
          302,
        );
      }
      const { url, cookie } = await startGoogle(deps, {
        intent,
        next,
        sessionUserId: user?.id,
        ...(deps.config.GOOGLE_MODE === 'fake'
          ? { fakeIdentity: fakeIdentityFromQuery(req.query) }
          : {}),
      });
      setOAuthCookie(deps, reply, cookie);
      return reply.redirect(url, 302);
    },
  );

  // A browser redirect from Google: answers with redirects only, never JSON.
  app.get('/google/callback', async (req, reply) => {
    const cookie = req.cookies?.[OAUTH_COOKIE];
    clearOAuthCookie(reply);
    try {
      const parsed = GoogleCallbackQuery.safeParse(req.query);
      const result = await finishGoogle(deps, {
        query: parsed.success ? parsed.data : {},
        cookie,
        now: deps.clock.now(),
      });
      if (result.sessionUserId)
        await issueSession(deps, reply, result.sessionUserId);
      return reply.redirect(result.redirect, 302);
    } catch (err) {
      deps.logger.warn(
        { code: (err as { code?: string }).code ?? 'unknown' },
        'google callback failed',
      );
      return reply.redirect(
        errorRedirect(deps, null, 'provider_unavailable', 'google'),
        302,
      );
    }
  });

  app.get(
    '/github/start',
    {
      errorHandler: startErrorHandler(deps, 'github', startedFrom),
      config: {
        rateLimit: {
          max: 20,
          timeWindow: '15 minutes',
          keyGenerator: (req) => clientIp(req),
        },
      },
    },
    async (req, reply) => {
      const { intent, next } = GoogleStartQuery.parse(req.query ?? {});
      // Linking GitHub from Settings stays on /github/connect.
      if (intent === 'link')
        throw new AppError(
          400,
          'invalid_request',
          'intent=link is not supported for GitHub.',
        );
      const { url, cookie } = await startGitHub(deps, { intent, next });
      setOAuthCookie(deps, reply, cookie);
      return reply.redirect(url, 302);
    },
  );

  app.post(
    '/signup',
    { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } },
    async (req, reply) => {
      const body = parse(SignUpBody, req.body);
      const result: SignUpResponse = await signUp(deps, body);
      return reply.code(201).send(result);
    },
  );

  /** Finishes a GitHub sign-up whose account shares no verified email. */
  app.post(
    '/signup/email',
    { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } },
    async (req, reply): Promise<Me> => {
      const body = parse(SignUpEmailBody, req.body);
      const user = await finishGitHubSignupWithEmail(deps, {
        cookie: req.cookies?.[PENDING_SIGNUP_COOKIE],
        email: body.email,
      });
      clearPendingSignupCookie(reply);
      await issueSession(deps, reply, user.id);
      reply.code(201);
      return toMe(deps.db, user, deps.config);
    },
  );

  app.post(
    '/resend-verification',
    {
      config: {
        rateLimit: {
          max: 3,
          timeWindow: '1 hour',
          // The key includes the email, so the body must be parsed first.
          hook: 'preHandler',
          keyGenerator: (req) =>
            `${clientIp(req)}:${String(
              (req.body as { email?: unknown } | undefined)?.email ?? '',
            )
              .trim()
              .toLowerCase()}`,
        },
      },
    },
    async (req): Promise<ResendVerificationResponse> => {
      const body = parse(ResendVerificationBody, req.body);
      return resendVerification(deps, body);
    },
  );

  app.post('/verify-email', async (req): Promise<VerifyEmailResponse> => {
    const body = parse(VerifyEmailBody, req.body);
    return verifyEmail(deps, body);
  });

  /** The owner approves or rejects a sign-up from the link in their "new sign-up" email. */
  app.post(
    '/signup-review',
    { config: { rateLimit: { max: 30, timeWindow: '15 minutes' } } },
    async (req): Promise<SignupReviewResponse> => {
      const body = parse(SignupReviewBody, req.body);
      return reviewSignup(deps, body);
    },
  );

  app.post(
    '/login',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '15 minutes',
          hook: 'preHandler',
          keyGenerator: (req) =>
            `${clientIp(req)}:${String(
              (req.body as { email?: unknown } | undefined)?.email ?? '',
            )
              .trim()
              .toLowerCase()}`,
        },
      },
    },
    async (req, reply): Promise<Me> => {
      const body = parse(LogInBody, req.body);
      const user = await logIn(deps, body);
      await issueSession(deps, reply, user.id);
      return toMe(deps.db, user, deps.config);
    },
  );

  app.post('/logout', async (_req, reply) => {
    clearSession(reply);
    return reply.code(204).send();
  });

  app.delete('/identities/google', async (req, reply) => {
    const user = await requireUser(req, reply, { allowUnapproved: true });
    await unlinkGoogle(deps, user.id);
    return reply.code(204).send();
  });

  app.post('/logout-everywhere', async (req, reply) => {
    const user = await requireUser(req, reply, { allowUnapproved: true });
    await logOutEverywhere(deps, user.id);
    clearSession(reply);
    return reply.code(204).send();
  });

  app.post(
    '/change-password',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '15 minutes',
          keyGenerator: (req) => clientIp(req),
        },
      },
    },
    async (req, reply) => {
      const user = await requireUser(req, reply);
      const body = parse(ChangePasswordBody, req.body);
      await changePassword(deps, user.id, body);
      // Every other session ended; this browser stays logged in.
      await issueSession(deps, reply, user.id);
      return reply.code(204).send();
    },
  );

  app.post(
    '/reset-request',
    {
      config: {
        rateLimit: {
          max: 3,
          timeWindow: '1 hour',
          hook: 'preHandler',
          keyGenerator: (req) =>
            `${clientIp(req)}:${String(
              (req.body as { email?: unknown } | undefined)?.email ?? '',
            )
              .trim()
              .toLowerCase()}`,
        },
      },
    },
    async (req): Promise<ResetRequestResponse> => {
      const body = parse(ResetRequestBody, req.body);
      return requestPasswordReset(deps, body);
    },
  );

  app.post(
    '/reset',
    { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } },
    async (req, reply) => {
      const body = parse(ResetPasswordBody, req.body);
      await resetPassword(deps, body);
      clearSession(reply);
      return reply.code(204).send();
    },
  );
};
