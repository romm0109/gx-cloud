import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import type Provider from 'oidc-provider';
import { corsOrigins } from './config.js';
import { clientIp } from './lib/client-ip.js';
import type { Deps } from './deps.js';
import { AppError, errorHandler } from './lib/errors.js';
import { refuseNul } from './lib/validate.js';
import { storageRoutes } from './lib/storage-routes.js';
import { registerMcp } from './mcp/server.js';
import { registerModules } from './modules/index.js';
import { createOidcProvider } from './modules/oauth/provider.js';
import { FsObjectStore } from './providers/store/index.js';
import { devRoutes } from './dev-routes.js';
import { runnerRoutes } from './runner-api/routes.js';

declare module 'fastify' {
  interface FastifyInstance {
    deps: Deps;
    /** The OAuth authorization server for `/mcp` (`modules/oauth`). */
    oidc: Provider;
  }
}

/** The Fastify instance for role `api`. */
export async function buildApp(deps: Deps): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: deps.logger,
    // Never `true`: that takes the left-most `X-Forwarded-For` entry, which the client writes,
    // and every per-IP rate limit would key on it. Use `clientIp(req)`, which honours
    // `TRUST_PROXY`, wherever the client's address matters.
    trustProxy: false,
    disableRequestLogging: deps.config.NODE_ENV === 'test',
  });

  app.decorate('deps', deps);
  app.decorate('oidc', createOidcProvider(deps));
  await app.register(cookie);
  // The dashboard may live on another origin (`app.<domain>` calling `api.<domain>`). Only
  // `/api/*` and `/oidc/interaction/*` answer cross-origin requests; `/mcp`, `/runner/*` and `/storage/*` aren't called
  // from browsers. The session cookie stays host-only and `SameSite=Lax`: `app.<domain>` and
  // `api.<domain>` are the same site, so the browser still sends it with `credentials: 'include'`.
  const origins = corsOrigins(deps.config);
  await app.register(cors, {
    delegator: (req, cb) => {
      // The dashboard's Allow page calls `/oidc/interaction/:uid/*` with the session cookie.
      if (req.url.startsWith('/oidc/interaction/'))
        return cb(null, {
          origin: origins,
          credentials: true,
          methods: ['GET', 'POST'],
        });
      if (!req.url.startsWith('/api/')) return cb(null, { origin: false });
      cb(null, {
        origin: origins,
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      });
    },
  });
  // Routes opt in with `config: { rateLimit: { max, timeWindow } }`. Keyed on the client's
  // address (`TRUST_PROXY`); a route's own `keyGenerator` must use `clientIp` too.
  // `RATE_LIMITS=false` (the e2e suite's server, never production) lets every request through.
  const limitsOff =
    !deps.config.RATE_LIMITS && deps.config.NODE_ENV !== 'production';
  await app.register(rateLimit, {
    global: false,
    keyGenerator: (req) => clientIp(req),
    ...(limitsOff ? { allowList: () => true } : {}),
  });

  app.addHook('preValidation', async (req) => {
    refuseNul(req.params);
    // `/mcp` checks a tool's arguments itself, to answer as a tool error. The runner's events are
    // judged one by one: a bad one is skipped, not a reason to refuse the batch.
    if (req.url.startsWith('/api/')) refuseNul(req.body);
  });

  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(() => {
    throw new AppError(404, 'not_found', 'Nothing exists at this address.');
  });

  if (deps.store instanceof FsObjectStore) {
    await app.register(storageRoutes, { deps, store: deps.store });
  }

  await registerModules(app, deps);
  await registerMcp(app, deps);
  await app.register(runnerRoutes, { prefix: '/runner/v1', deps });
  if (deps.config.NODE_ENV === 'development')
    await app.register(devRoutes, { deps });
  return app;
}
