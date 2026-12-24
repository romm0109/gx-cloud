import { oidcPayloads } from '@graph-execution-cloud/db';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type Provider from 'oidc-provider';
import { errors, type InteractionResults } from 'oidc-provider';
import type { Deps } from '../../deps.js';
import { currentUser, requireUser, type UserRow } from '../../lib/auth.js';
import { AppError } from '../../lib/errors.js';
import { mcpResource } from './provider.js';

type Interaction = Awaited<ReturnType<Provider['interactionDetails']>>;
type Grant = InstanceType<Provider['Grant']>;

/**
 * The scopes the provider knows (its `scopes` config). The library checks a grant's OIDC scope
 * against every requested one of these, `mcp` included, besides the `/mcp` resource scope.
 */
const OIDC_SCOPES = ['openid', 'offline_access', 'mcp'];

export const interactionExpired = () =>
  new AppError(
    404,
    'interaction_expired',
    'This connection request expired. Start again from your app.',
  );

const appUrl = (deps: Deps) => deps.config.APP_URL.replace(/\/+$/, '');

/** The scopes the client asked for (`mcp` when it named none). */
function requestedScopes(details: Interaction): string[] {
  return String(details.params.scope ?? 'mcp')
    .split(' ')
    .filter(Boolean);
}

/**
 * The interaction behind `:uid`, or `null` when it's unknown, expired, or the interaction
 * cookie belongs to another one.
 */
async function findInteraction(
  provider: Provider,
  req: FastifyRequest<{ Params: { uid: string } }>,
  reply: FastifyReply,
): Promise<Interaction | null> {
  try {
    const details = await provider.interactionDetails(req.raw, reply.raw);
    return details.uid === req.params.uid ? details : null;
  } catch (err) {
    if (err instanceof errors.SessionNotFound) return null;
    throw err;
  }
}

/** True when `grant` belongs to this user and client and covers `scopes` on `/mcp`. */
function grantCovers(
  grant: Grant | undefined,
  userId: string,
  clientId: string,
  resource: string,
  scopes: string[],
): grant is Grant {
  if (!grant || grant.accountId !== userId || grant.clientId !== clientId)
    return false;
  if (!grant.getResourceScope(resource).split(' ').includes('mcp'))
    return false;
  const oidc = new Set(grant.getOIDCScope().split(' '));
  return scopes
    .filter((s) => OIDC_SCOPES.includes(s))
    .every((s) => oidc.has(s));
}

/** The user's newest unexpired grant for this client that covers `scopes` on `/mcp`. */
async function findActiveGrant(
  deps: Deps,
  provider: Provider,
  user: UserRow,
  clientId: string,
  scopes: string[],
): Promise<Grant | undefined> {
  const resource = mcpResource(deps);
  const rows = await deps.db
    .select({ id: oidcPayloads.id })
    .from(oidcPayloads)
    .where(
      and(
        eq(oidcPayloads.model, 'Grant'),
        eq(oidcPayloads.userId, user.id),
        sql`${oidcPayloads.payload}->>'clientId' = ${clientId}`,
        gt(oidcPayloads.expiresAt, deps.clock.now()),
      ),
    )
    .orderBy(desc(oidcPayloads.createdAt));
  for (const { id } of rows) {
    const grant = await provider.Grant.find(id);
    if (grantCovers(grant, user.id, clientId, resource, scopes)) return grant;
  }
  return undefined;
}

/**
 * The login and consent steps of `/oidc/auth`. The library sends the browser to
 * `GET /oidc/interaction/:uid`; that finishes at once for a logged-in user who already approved
 * the client, and otherwise hands over to the dashboard's `/connect/:uid` page, which calls the
 * JSON routes below with the gx session cookie.
 */
export function registerInteractionRoutes(
  app: FastifyInstance,
  deps: Deps,
): void {
  const provider = app.oidc;
  const resource = mcpResource(deps);
  type Req = FastifyRequest<{ Params: { uid: string } }>;

  /** The interaction, or `404 interaction_expired`. */
  const interaction = async (req: Req, reply: FastifyReply) => {
    const details = await findInteraction(provider, req, reply);
    if (!details) throw interactionExpired();
    return details;
  };

  app.get<{ Params: { uid: string } }>(
    '/oidc/interaction/:uid',
    async (req, reply) => {
      const details = await findInteraction(provider, req, reply);
      if (!details) return reply.redirect(`${appUrl(deps)}/connect/expired`);

      const user = await currentUser(req, reply);
      if (user) {
        const grant = await findActiveGrant(
          deps,
          provider,
          user,
          String(details.params.client_id),
          requestedScopes(details),
        );
        if (grant) {
          const result: InteractionResults = {
            login: { accountId: user.id },
            consent: { grantId: grant.jti },
          };
          reply.hijack();
          await provider.interactionFinished(req.raw, reply.raw, result, {
            mergeWithLastSubmission: false,
          });
          return;
        }
      }
      return reply.redirect(
        `${appUrl(deps)}/connect/${encodeURIComponent(details.uid)}`,
      );
    },
  );

  app.get<{ Params: { uid: string } }>(
    '/oidc/interaction/:uid/details',
    async (req, reply) => {
      const user = await requireUser(req, reply);
      const details = await interaction(req, reply);
      const client = await provider.Client.find(
        String(details.params.client_id),
      );
      if (!client) throw interactionExpired();
      return {
        clientName: client.clientName ?? 'An MCP app',
        clientUri: client.clientUri ?? null,
        redirectHost: new URL(String(details.params.redirect_uri)).host,
        scopes: requestedScopes(details),
        email: user.email,
      };
    },
  );

  app.post<{ Params: { uid: string } }>(
    '/oidc/interaction/:uid/confirm',
    async (req, reply) => {
      const user = await requireUser(req, reply);
      const details = await interaction(req, reply);
      const clientId = String(details.params.client_id);
      const scopes = requestedScopes(details);

      // Extend the grant this flow already has, or the user's existing one for this client,
      // so a client keeps one grant (one row in Connected apps).
      let grant: Grant | undefined;
      if (details.grantId) {
        const g = await provider.Grant.find(details.grantId);
        if (g?.accountId === user.id && g.clientId === clientId) grant = g;
      }
      grant ??= await findActiveGrant(deps, provider, user, clientId, ['mcp']);
      grant ??= new provider.Grant({ accountId: user.id, clientId });

      const oidcScopes = scopes.filter((s) => OIDC_SCOPES.includes(s));
      if (oidcScopes.length) grant.addOIDCScope(oidcScopes.join(' '));
      grant.addResourceScope(resource, 'mcp');
      const grantId = await grant.save();

      const redirectTo = await provider.interactionResult(
        req.raw,
        reply.raw,
        { login: { accountId: user.id }, consent: { grantId } },
        { mergeWithLastSubmission: false },
      );
      return { redirectTo };
    },
  );

  app.post<{ Params: { uid: string } }>(
    '/oidc/interaction/:uid/abort',
    async (req, reply) => {
      await requireUser(req, reply);
      await interaction(req, reply);
      const redirectTo = await provider.interactionResult(
        req.raw,
        reply.raw,
        { error: 'access_denied', error_description: 'The user declined.' },
        { mergeWithLastSubmission: false },
      );
      return { redirectTo };
    },
  );
}
