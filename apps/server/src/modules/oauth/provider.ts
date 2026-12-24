import { oidcPayloads, users } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, eq, sql } from 'drizzle-orm';
import Provider, {
  errors,
  interactionPolicy,
  type Configuration,
} from 'oidc-provider';
import type { Deps } from '../../deps.js';
import { approvalError } from '../../lib/approval.js';
import { createAdapterClass } from './adapter.js';

const DAY = 86_400;
const GRANT_TTL = 90 * DAY;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
export const INVALID_REDIRECT_URI_MESSAGE =
  'Redirect URIs must use https, or http on localhost.';

/** `PUBLIC_API_URL` without a trailing slash. */
export function apiBaseUrl(deps: Pick<Deps, 'config'>): string {
  return deps.config.PUBLIC_API_URL.replace(/\/+$/, '');
}

/** The OAuth issuer, `<PUBLIC_API_URL>/oidc`. */
export function oidcIssuer(deps: Pick<Deps, 'config'>): string {
  return `${apiBaseUrl(deps)}/oidc`;
}

/** The one resource tokens are issued for, `<PUBLIC_API_URL>/mcp`. */
export function mcpResource(deps: Pick<Deps, 'config'>): string {
  return `${apiBaseUrl(deps)}/mcp`;
}

/** `https:` anywhere, or `http:` on a loopback host (any port). */
export function isAllowedRedirectUri(uri: unknown): boolean {
  if (typeof uri !== 'string') return false;
  const parsed = URL.parse(uri);
  if (!parsed) return false;
  if (parsed.protocol === 'https:') return true;
  return parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname);
}

function invalidRedirectUri(): Error {
  const e = new errors.InvalidRedirectUri();
  e.error_description = INVALID_REDIRECT_URI_MESSAGE;
  return e;
}

/**
 * Pushes a grant's expiry (`expires_at` and `payload.exp`) out to now + its 90-day lifetime. One
 * atomic update that never moves the expiry earlier.
 */
export async function extendGrant(
  deps: Pick<Deps, 'db' | 'clock'>,
  grantId: string,
): Promise<void> {
  const expiresAt = new Date(deps.clock.now().getTime() + GRANT_TTL * 1000);
  const exp = Math.floor(expiresAt.getTime() / 1000);
  await deps.db
    .update(oidcPayloads)
    .set({
      expiresAt: sql`greatest(${oidcPayloads.expiresAt}, ${expiresAt.toISOString()}::timestamptz)`,
      payload: sql`jsonb_set(${oidcPayloads.payload}, '{exp}', to_jsonb(greatest(coalesce((${oidcPayloads.payload}->>'exp')::bigint, 0), ${exp}::bigint)))`,
    })
    .where(and(eq(oidcPayloads.model, 'Grant'), eq(oidcPayloads.id, grantId)));
}

/**
 * The library's default prompts, plus a login check that always asks for interaction. The
 * provider's own login session (and the grant it remembers) must never finish `/oidc/auth` by
 * itself: every authorization goes through `GET /oidc/interaction/:uid`, which checks the gx
 * session. The check is satisfied only by the result of that interaction.
 */
function interactionPolicyRequiringGxSession() {
  const policy = interactionPolicy.base();
  const login = policy.get('login');
  if (!login) throw new Error('oidc-provider has no login prompt');
  login.checks.add(
    new interactionPolicy.Check(
      'gx_session',
      'every authorization checks the gx session',
      'login_required',
      (ctx) =>
        ctx.oidc.result?.login
          ? interactionPolicy.Check.NO_NEED_TO_PROMPT
          : interactionPolicy.Check.REQUEST_PROMPT,
    ),
  );
  return policy;
}

/** The OAuth 2.1 authorization server for `/mcp`, mounted under `/oidc`. One per app. */
export function createOidcProvider(deps: Deps): Provider {
  const resource = mcpResource(deps);

  const configuration: Configuration = {
    adapter: createAdapterClass(deps.db, deps.clock),
    jwks: deps.config.OIDC_JWKS as Configuration['jwks'],
    cookies: { keys: [`${deps.config.JWT_SECRET}:oidc-cookies`] },
    pkce: { required: () => true },
    scopes: ['openid', 'offline_access', 'mcp'],
    claims: { openid: ['sub'], email: ['email'] },
    features: {
      registration: { enabled: true },
      revocation: { enabled: true },
      devInteractions: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, indicator) => {
          if (indicator !== resource) throw new errors.InvalidTarget();
          return {
            scope: 'mcp',
            audience: resource,
            accessTokenFormat: 'opaque',
            accessTokenTTL: 3600,
          };
        },
      },
    },
    clientDefaults: {
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    // Checked on registration (and whenever a stored client is loaded).
    extraClientMetadata: {
      properties: ['redirect_uris'],
      validator(_ctx, key, value) {
        if (key !== 'redirect_uris' || !Array.isArray(value)) return;
        if (!value.every(isAllowedRedirectUri)) throw invalidRedirectUri();
      },
    },
    ttl: {
      AccessToken: 3600,
      AuthorizationCode: 60,
      Interaction: 600,
      // The gx session is the real login; the provider's own one only spans a flow.
      Session: 600,
      Grant: GRANT_TTL,
      RefreshToken: 90 * DAY,
    },
    rotateRefreshToken: true,
    // Codes and tokens never die with the provider's short login session: by default the
    // library ties them to it unless `offline_access` was granted, which it only keeps with
    // `prompt=consent` (MCP clients usually ask for just `mcp`).
    expiresWithSession: () => false,
    issueRefreshToken: (_ctx, client) =>
      client.grantTypeAllowed('refresh_token'),
    interactions: {
      policy: interactionPolicyRequiringGxSession(),
      url: (_ctx, interaction) => `/oidc/interaction/${interaction.uid}`,
    },
    findAccount: async (_ctx, id) => {
      if (!UUID_RE.test(id)) return undefined;
      const [user] = await deps.db
        .select({
          id: users.id,
          email: users.email,
          suspendedAt: users.suspendedAt,
          approval: users.approval,
        })
        .from(users)
        .where(eq(users.id, id));
      if (!user || user.suspendedAt || approvalError(user, deps.config))
        return undefined;
      return {
        accountId: id,
        claims: () => ({ sub: toApiId('usr', id), email: user.email }),
      };
    },
  };

  const provider = new Provider(oidcIssuer(deps), configuration);
  // Koa reads `X-Forwarded-Proto`/`-Host` (for absolute URLs and secure cookies) only with
  // `proxy` on. The `/oidc` forwarder in routes.ts overwrites all three `X-Forwarded-*` headers
  // before the library sees a request (proto and host from `PUBLIC_API_URL`, `for` with
  // `clientIp(req)`, which honours `TRUST_PROXY`), so nothing a client sends is trusted here.
  provider.proxy = true;
  provider.maxIpsCount = 1;

  // A connection lasts while it is used: every successful `/oidc/token` call pushes its grant's
  // expiry out to 90 days from now, before the response is sent.
  provider.use(async (ctx, next) => {
    await next();
    if (ctx.oidc?.route !== 'token' || ctx.status !== 200) return;
    const { entities } = ctx.oidc;
    const grantId =
      entities.RefreshToken?.grantId ??
      entities.AccessToken?.grantId ??
      entities.Grant?.jti;
    if (grantId) await extendGrant(deps, grantId);
  });
  return provider;
}
