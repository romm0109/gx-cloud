import type {
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  RouteShorthandOptions,
} from 'fastify';
import type { Deps } from '../../deps.js';
import { clientIp } from '../../lib/client-ip.js';
import { registerInteractionRoutes } from './interaction-routes.js';
import { apiBaseUrl, mcpResource, oidcIssuer } from './provider.js';

const MOUNT = '/oidc';

/**
 * The OAuth authorization server for `/mcp`: `oidc-provider` mounted under `/oidc`, plus the
 * discovery documents MCP clients read first (RFC 9728 and RFC 8414).
 */
export const oauthRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  const provider = app.oidc;
  const callback = provider.callback();
  const publicUrl = new URL(apiBaseUrl(deps));

  provider.on('server_error', (_ctx, err) => {
    deps.logger.error({ err }, 'oidc-provider error');
  });

  // The library reads request bodies itself; leave them unread (this plugin only).
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', (_req, _payload, done) => done(null));

  const forward = (req: FastifyRequest, reply: FastifyReply) => {
    reply.hijack();
    const raw = req.raw as typeof req.raw & { originalUrl?: string };
    const url = raw.url ?? MOUNT;
    let rest = url.slice(MOUNT.length);
    if (!rest.startsWith('/')) rest = `/${rest}`;
    // The library takes its mount path from `originalUrl` minus `url`, and builds its URLs from
    // the request's host: pin both to the issuer so endpoints always match it.
    raw.originalUrl = url;
    raw.url = rest;
    raw.headers['x-forwarded-host'] = publicUrl.host;
    raw.headers['x-forwarded-proto'] = publicUrl.protocol.slice(0, -1);
    // The client's address as the rate limits see it (`TRUST_PROXY`), never the client's own.
    raw.headers['x-forwarded-for'] = clientIp(req);
    void callback(raw, reply.raw);
  };

  const limited = (max: number, timeWindow: string): RouteShorthandOptions => ({
    config: { rateLimit: { max, timeWindow } },
  });
  // Open registration and the token endpoint need abuse limits; the library has none.
  app.all(`${MOUNT}/reg`, limited(30, '1 hour'), forward);
  app.all(`${MOUNT}/token`, limited(120, '1 minute'), forward);
  app.all(MOUNT, forward);
  app.all(`${MOUNT}/*`, forward);

  // Login and consent: more specific than `/oidc/*`, so Fastify picks these.
  registerInteractionRoutes(app, deps);

  const protectedResource = {
    resource: mcpResource(deps),
    authorization_servers: [oidcIssuer(deps)],
    scopes_supported: ['mcp'],
    bearer_methods_supported: ['header'],
    resource_name: 'gx Cloud',
  };
  const sendProtectedResource = async (
    _req: FastifyRequest,
    reply: FastifyReply,
  ) => reply.header('access-control-allow-origin', '*').send(protectedResource);
  app.get('/.well-known/oauth-protected-resource', sendProtectedResource);
  app.get('/.well-known/oauth-protected-resource/mcp', sendProtectedResource);

  const sendAuthorizationServer = async (
    _req: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const res = await app.inject({
      method: 'GET',
      url: `${MOUNT}/.well-known/openid-configuration`,
    });
    if (res.statusCode !== 200) {
      throw new Error(
        `oidc-provider discovery answered ${res.statusCode}: ${res.body}`,
      );
    }
    return reply
      .header('access-control-allow-origin', '*')
      .header('cache-control', 'public, max-age=300')
      .send(res.json());
  };
  app.get(
    '/.well-known/oauth-authorization-server/oidc',
    sendAuthorizationServer,
  );
  app.get('/.well-known/oauth-authorization-server', sendAuthorizationServer);
};
