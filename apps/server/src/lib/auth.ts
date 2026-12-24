import {
  ENDED_RUN_STATUSES,
  apiKeys,
  oidcPayloads,
  runs,
  sandboxes,
  users,
  type Db,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, eq, isNull, lt, or } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from '../deps.js';
import {
  hashKey,
  isExpired,
  KEY_PREFIX,
  type ApiKeyRow,
} from '../modules/api-keys/service.js';
import { mcpResource } from '../modules/oauth/provider.js';
import {
  newestOfKind,
  hashToken,
  AGENT_TOKEN_PREFIX,
  RUN_TOKEN_PREFIX,
  type RunRow,
  type SandboxRow,
} from '../modules/sandboxes/service.js';
import { approvalError } from './approval.js';
import { AppError } from './errors.js';
import { issueSession, readSession } from './session.js';

/** Authentication guards (implementation guide §5.7). */

export type UserRow = typeof users.$inferSelect;

const REISSUE_AFTER_SECONDS = 24 * 3600;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const notLoggedIn = () =>
  new AppError(401, 'not_logged_in', 'Log in to continue.');
export const accountSuspended = () =>
  new AppError(
    403,
    'account_suspended',
    'This account is suspended. Contact support.',
  );

/**
 * The session's user before the suspension check: `null` when the session is missing,
 * expired, issued before `sessions_valid_after`, or the user is gone. Re-issues the cookie
 * once the token is more than a day old.
 */
async function sessionUser(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<UserRow | null> {
  const deps = req.server.deps;
  const session = await readSession(deps, req);
  if (!session || !UUID_RE.test(session.sub)) return null;
  const [user] = await deps.db
    .select()
    .from(users)
    .where(eq(users.id, session.sub))
    .limit(1);
  if (!user) return null;
  // Whole seconds: a token issued in the same second as `sessions_valid_after` still counts.
  if (session.iat < Math.floor(user.sessionsValidAfter.getTime() / 1000))
    return null;
  if (user.suspendedAt) return user;
  const nowSeconds = Math.floor(deps.clock.now().getTime() / 1000);
  if (nowSeconds - session.iat > REISSUE_AFTER_SECONDS)
    await issueSession(deps, reply, user.id);
  return user;
}

/**
 * Why `user` may not use the product: `403 account_suspended`, `403 account_pending` (waiting
 * for the owner's approval) or `403 account_rejected`; `null` when they may.
 */
export function accessError(
  user: UserRow,
  config: Deps['config'],
): AppError | null {
  if (user.suspendedAt) return accountSuspended();
  return approvalError(user, config);
}

/**
 * The logged-in dashboard user, or `null` where `requireUser` would throw (no valid session,
 * or the user is suspended or not approved).
 */
export async function currentUser(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<UserRow | null> {
  const user = await sessionUser(req, reply);
  return user && !accessError(user, req.server.deps.config) ? user : null;
}

/**
 * The logged-in dashboard user. Throws `401 not_logged_in` without a valid session
 * (missing, expired, issued before `sessions_valid_after`, or the user is gone),
 * `403 account_suspended`, and `403 account_pending` or `403 account_rejected` unless
 * `allowUnapproved` (the few routes a waiting user needs: `/me`, logging out, deleting the
 * account). Re-issues the cookie once the token is more than a day old.
 */
export async function requireUser(
  req: FastifyRequest,
  reply: FastifyReply,
  opts: { allowUnapproved?: boolean } = {},
): Promise<UserRow> {
  const user = await sessionUser(req, reply);
  if (!user) throw notLoggedIn();
  if (user.suspendedAt) throw accountSuspended();
  if (!opts.allowUnapproved) {
    const err = approvalError(user, req.server.deps.config);
    if (err) throw err;
  }
  return user;
}

export const invalidApiKey = () =>
  new AppError(
    401,
    'invalid_api_key',
    'This API key isn’t valid. Create a key in Settings › API keys and update your agent’s MCP config.',
  );

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
/** `D MMM YYYY` in UTC, e.g. `19 Dec 2026`. */
const formatDay = (d: Date) =>
  `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;

const LAST_USED_RESOLUTION_MS = 60_000;

/**
 * The user and key behind `Authorization: Bearer gx_…` (the coding agent's MCP calls).
 * Throws `401 invalid_api_key` (missing, malformed, unknown or revoked), `401 api_key_expired`
 * and `403 account_suspended`. Updates `last_used_at` at most once a minute.
 */
export async function requireApiKey(
  req: FastifyRequest,
  deps: Deps = req.server.deps,
): Promise<{ user: UserRow; apiKey: ApiKeyRow }> {
  const header = req.headers.authorization;
  const match =
    typeof header === 'string' ? /^Bearer\s+(\S+)\s*$/i.exec(header) : null;
  const key = match?.[1];
  if (!key || !key.startsWith(KEY_PREFIX)) throw invalidApiKey();

  const [found] = await deps.db
    .select({ apiKey: apiKeys, user: users })
    .from(apiKeys)
    .innerJoin(users, eq(users.id, apiKeys.userId))
    .where(eq(apiKeys.keyHash, hashKey(key)))
    .limit(1);
  if (!found) throw invalidApiKey();
  const { apiKey, user } = found;

  const now = deps.clock.now();
  if (isExpired(apiKey, now)) {
    throw new AppError(
      401,
      'api_key_expired',
      `This API key expired on ${formatDay(apiKey.expiresAt!)}, create a new one in Settings.`,
    );
  }
  const denied = accessError(user, deps.config);
  if (denied) throw denied;

  const [updated] = await deps.db
    .update(apiKeys)
    .set({ lastUsedAt: now })
    .where(
      and(
        eq(apiKeys.id, apiKey.id),
        or(
          isNull(apiKeys.lastUsedAt),
          lt(
            apiKeys.lastUsedAt,
            new Date(now.getTime() - LAST_USED_RESOLUTION_MS),
          ),
        ),
      ),
    )
    .returning({ lastUsedAt: apiKeys.lastUsedAt });
  return {
    user,
    apiKey: updated ? { ...apiKey, lastUsedAt: updated.lastUsedAt } : apiKey,
  };
}

/* ---------------- `/mcp`: API keys or OAuth access tokens ---------------- */

export const invalidToken = () =>
  new AppError(
    401,
    'invalid_token',
    'This connection expired or was disconnected. Reconnect gx in your app.',
  );

/** How a `/mcp` call authenticated. */
export type McpAuth =
  | { kind: 'api_key'; apiKey: ApiKeyRow }
  | { kind: 'oauth'; grantId: string; clientId: string };

/**
 * The user behind a `/mcp` call. A bearer starting with `gx_` is an API key (`requireApiKey`,
 * unchanged); anything else is an opaque OAuth access token from the provider at `/oidc`.
 * Throws `401 invalid_api_key` without a bearer, `401 invalid_token` for an unknown, expired,
 * wrong-audience or revoked token or one issued before `sessions_valid_after`, and
 * `403 account_suspended`. Updates the grant's `last_used_at` at most once a minute.
 */
export async function requireMcpAuth(
  req: FastifyRequest,
  deps: Deps = req.server.deps,
): Promise<{ user: UserRow; auth: McpAuth }> {
  const header = req.headers.authorization;
  const match =
    typeof header === 'string' ? /^Bearer\s+(\S+)\s*$/i.exec(header) : null;
  const value = match?.[1];
  if (!value) throw invalidApiKey();
  if (value.startsWith(KEY_PREFIX)) {
    const { user, apiKey } = await requireApiKey(req, deps);
    return { user, auth: { kind: 'api_key', apiKey } };
  }

  const provider = req.server.oidc;
  const now = deps.clock.now();
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const token = await provider.AccessToken.find(value);
  if (!token || token.isExpired || !token.exp || token.exp <= nowSeconds)
    throw invalidToken();

  const aud: unknown = token.aud;
  const resource = mcpResource(deps);
  const audOk = Array.isArray(aud)
    ? aud.length === 1 && aud[0] === resource
    : aud === resource;
  if (!audOk) throw invalidToken();
  if (
    !String(token.scope ?? '')
      .split(' ')
      .includes('mcp')
  )
    throw invalidToken();

  const grantId = token.grantId;
  const accountId = token.accountId;
  const clientId = token.clientId;
  if (!grantId || !accountId || !clientId) throw invalidToken();
  const grant = await provider.Grant.find(grantId);
  if (!grant || grant.accountId !== accountId) throw invalidToken();

  if (!UUID_RE.test(accountId)) throw invalidToken();
  const [user] = await deps.db
    .select()
    .from(users)
    .where(eq(users.id, accountId))
    .limit(1);
  if (!user) throw invalidToken();

  // When the token was issued, on `deps.clock`: the adapter stamps `expires_at` with it, while
  // the library's `iat` and `exp` use real time. In production the two agree.
  const [row] = await deps.db
    .select({ expiresAt: oidcPayloads.expiresAt })
    .from(oidcPayloads)
    .where(
      and(
        eq(oidcPayloads.model, 'AccessToken'),
        eq(oidcPayloads.id, token.jti),
      ),
    )
    .limit(1);
  if (!row?.expiresAt) throw invalidToken();
  const issuedAtSeconds = Math.floor(
    (row.expiresAt.getTime() - (token.exp - (token.iat ?? token.exp)) * 1000) /
      1000,
  );
  // Whole seconds, like sessions: a token issued in the same second still counts.
  if (issuedAtSeconds < Math.floor(user.sessionsValidAfter.getTime() / 1000))
    throw invalidToken();
  const denied = accessError(user, deps.config);
  if (denied) throw denied;

  await deps.db
    .update(oidcPayloads)
    .set({ lastUsedAt: now })
    .where(
      and(
        eq(oidcPayloads.model, 'Grant'),
        eq(oidcPayloads.id, grantId),
        or(
          isNull(oidcPayloads.lastUsedAt),
          lt(
            oidcPayloads.lastUsedAt,
            new Date(now.getTime() - LAST_USED_RESOLUTION_MS),
          ),
        ),
      ),
    );
  return { user, auth: { kind: 'oauth', grantId, clientId } };
}

/* ---------------- Run tokens (the runner) ---------------- */

export const invalidRunToken = () =>
  new AppError(401, 'invalid_run_token', 'This run token isn’t valid.');
export const staleSandbox = () =>
  new AppError(
    410,
    'stale_sandbox',
    'This sandbox no longer works on the run: a newer sandbox replaced it, it was stopped, or the run ended.',
  );

const ENDED = new Set<string>(ENDED_RUN_STATUSES);

/** Which of a sandbox's tokens a request carried: the runner's own, or its agents'. */
export type SandboxTokenKind = 'run' | 'agent';

export type RunTokenLookup =
  | { kind: 'unknown' }
  | { kind: 'stale' }
  | {
      kind: 'ok';
      run: RunRow;
      sandbox: SandboxRow;
      /** `agent` only when `allowAgentToken` let an agent token through. */
      as: SandboxTokenKind;
    };

/**
 * Like `resolveRunToken`, but tells an unknown token from a stale one (the egress gateway's error
 * codes). An agent token (`gxa_…`) is unknown unless `allowAgentToken`: only the gateway's model
 * routes and proxy take one. Both tokens of a sandbox stop working at the same moment.
 */
export async function lookupRunToken(
  db: Db | Tx,
  token: string,
  opts: { allowAgentToken?: boolean } = {},
): Promise<RunTokenLookup> {
  const as: SandboxTokenKind | null = token.startsWith(RUN_TOKEN_PREFIX)
    ? 'run'
    : opts.allowAgentToken && token.startsWith(AGENT_TOKEN_PREFIX)
      ? 'agent'
      : null;
  if (!as) return { kind: 'unknown' };
  const [found] = await db
    .select({ sandbox: sandboxes, run: runs })
    .from(sandboxes)
    .innerJoin(runs, eq(runs.id, sandboxes.runId))
    .where(
      as === 'run'
        ? eq(sandboxes.runTokenHash, hashToken(token))
        : eq(sandboxes.agentTokenHash, hashToken(token)),
    )
    .limit(1);
  if (!found) return { kind: 'unknown' };
  const { sandbox, run } = found;
  if (
    sandbox.status === 'lost' ||
    sandbox.status === 'destroyed' ||
    ENDED.has(run.status)
  )
    return { kind: 'stale' };
  const newest = await newestOfKind(db, sandbox);
  if (!newest || newest.id !== sandbox.id) return { kind: 'stale' };
  return { kind: 'ok', run, sandbox, as };
}

/**
 * The run and sandbox behind a run token, or null when the token is unknown, belongs to an
 * older generation, a `lost` or `destroyed` sandbox, or an ended run. Used without Fastify
 * by the egress gateway.
 */
export async function resolveRunToken(
  db: Db | Tx,
  token: string,
): Promise<{ run: RunRow; sandbox: SandboxRow } | null> {
  const r = await lookupRunToken(db, token);
  return r.kind === 'ok' ? { run: r.run, sandbox: r.sandbox } : null;
}

/**
 * The run and sandbox behind `Authorization: Bearer <run token>` (the runner's calls).
 * Throws `401 invalid_run_token` for an unknown token, an agent token included (agents never
 * reach the runner API), and `410 stale_sandbox` otherwise.
 */
export async function requireRunToken(
  req: FastifyRequest,
  deps: Deps = req.server.deps,
): Promise<{ run: RunRow; sandbox: SandboxRow }> {
  const header = req.headers.authorization;
  const match =
    typeof header === 'string' ? /^Bearer\s+(\S+)\s*$/i.exec(header) : null;
  const token = match?.[1];
  if (!token) throw invalidRunToken();
  const r = await lookupRunToken(deps.db, token);
  if (r.kind === 'unknown') throw invalidRunToken();
  if (r.kind === 'stale') throw staleSandbox();
  return { run: r.run, sandbox: r.sandbox };
}
