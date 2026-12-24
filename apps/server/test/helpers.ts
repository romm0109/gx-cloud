import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ApiKeyDto,
  CreateApiKeyBody,
} from '@graph-execution-cloud/contracts';
import { createDb, users, withTx } from '@graph-execution-cloud/db';
import { addGrant } from '../src/modules/usage/balance.js';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  startFakeAnthropic,
  startFakeGitHub,
  startFakeOpenAI,
  type FakeAnthropic,
  type FakeGitHub,
  type FakeOpenAI,
} from '@graph-execution-cloud/testing';
import { runOnce, Logger } from 'graphile-worker';
import pg from 'pg';
import { inject } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import { closeDeps, createDeps, type Deps } from '../src/deps.js';
import { TestClock } from '../src/lib/clock.js';
import { createLogger } from '../src/lib/logger.js';
import { MemoryEmailSender } from '../src/providers/email/index.js';
import { MemoryPushSender } from '../src/providers/push/index.js';
import { MemorySandboxProvider } from '../src/providers/sandbox/index.js';
import { MemorySlackSender } from '../src/providers/slack/index.js';
import { findMissingSections } from '../src/modules/prd/headings.js';
import { withRequiredSections } from './prd.js';
import { FsObjectStore } from '../src/providers/store/index.js';
import { buildTaskList, handlers } from '../src/worker/task-list.js';

export const TEST_JWT_SECRET = 'test-jwt-secret-0123456789abcdef0123456789';
export const TEST_MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
export const TEST_GITHUB_CLIENT_ID = 'test-client-id';
export const TEST_GITHUB_CLIENT_SECRET = 'test-client-secret';
export const TEST_START_TIME = new Date('2026-11-19T12:00:00Z');

const quietGraphileLogger = new Logger(() => () => {});

/** Creates a fresh database `test_<random>` from the migrated template and returns its URL. */
export async function createTestDb(): Promise<string> {
  const base = inject('pgBaseUrl');
  const name = `test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: `${base}/postgres` });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE "gx_template"`);
  } finally {
    await admin.end();
  }
  return `${base}/${name}`;
}

export type TestDeps = Deps & {
  clock: TestClock;
  store: FsObjectStore;
  fakes: {
    github: FakeGitHub;
    anthropic: FakeAnthropic;
    openai: FakeOpenAI;
    email: MemoryEmailSender;
    push: MemoryPushSender;
    slack: MemorySlackSender;
    sandboxes: MemorySandboxProvider;
  };
  close(): Promise<void>;
};

/**
 * Deps for one test file: a fresh database, a fake GitHub, Anthropic and OpenAI, a test clock
 * starting at 2026-11-19T12:00:00Z, memory senders and sandboxes, and a temp object store.
 */
export async function createTestDeps(
  overrides: Partial<Omit<Deps, 'config'>> & { config?: Partial<Config> } = {},
): Promise<TestDeps> {
  const { config: configOverrides, ...depOverrides } = overrides;
  const dbUrl = await createTestDb();
  const github = await startFakeGitHub({
    clientId: TEST_GITHUB_CLIENT_ID,
    clientSecret: TEST_GITHUB_CLIENT_SECRET,
  });
  const anthropic = await startFakeAnthropic();
  const openai = await startFakeOpenAI();
  const tmp = mkdtempSync(join(tmpdir(), 'gx-test-'));

  const config: Config = {
    ...loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: process.env.LOG_LEVEL ?? 'silent',
      ROLE: 'all',
      DATABASE_URL: dbUrl,
      JWT_SECRET: TEST_JWT_SECRET,
      MASTER_KEYS: JSON.stringify({ 1: TEST_MASTER_KEY }),
      MASTER_KEY_VERSION: '1',
      APP_URL: 'http://app.test',
      PUBLIC_API_URL: 'http://api.test',
      EGRESS_PUBLIC_URL: 'http://egress.test',
      GITHUB_MODE: 'fake',
      GITHUB_CLIENT_ID: TEST_GITHUB_CLIENT_ID,
      GITHUB_CLIENT_SECRET: TEST_GITHUB_CLIENT_SECRET,
      GITHUB_API_URL: github.apiUrl,
      GITHUB_WEB_URL: github.webUrl,
      ANTHROPIC_API_URL: anthropic.url,
      OPENAI_API_URL: openai.url,
      STORAGE_DIR: join(tmp, 'storage'),
      SANDBOX_ROOT: join(tmp, 'sandboxes'),
      EMAIL_OUTBOX_FILE: join(tmp, 'outbox.jsonl'),
      // No sandbox cap: specs of the cap set their own.
      MAX_SANDBOXES: '0',
      // No per-run slice cap: specs of the cap set their own.
      SLICE_SANDBOXES_PER_RUN: '0',
    }),
    ...configOverrides,
  };

  const clock = new TestClock(TEST_START_TIME);
  const email = new MemoryEmailSender();
  const push = new MemoryPushSender();
  const slack = new MemorySlackSender();
  const sandboxes = new MemorySandboxProvider();
  const store = new FsObjectStore({
    dir: config.STORAGE_DIR,
    publicUrl: config.PUBLIC_API_URL,
    signingKey: config.JWT_SECRET,
    // The clock the deps end up with (an e2e test may pass the system clock).
    now: () => (depOverrides.clock ?? clock).now(),
  });
  const { db, pool } = createDb(config.DATABASE_URL, { max: 10 });

  const deps = await createDeps(config, {
    db,
    pool,
    clock,
    email,
    push,
    slack,
    sandboxes,
    store,
    logger: createLogger(config.LOG_LEVEL),
    // Far in the past: a spec isn't in the watchdog's boot grace unless it picks `bootedAt`.
    bootedAt: new Date(0),
    ...depOverrides,
  });

  let closed = false;
  return Object.assign(deps as Deps, {
    clock: deps.clock as TestClock,
    store: deps.store as FsObjectStore,
    fakes: { github, anthropic, openai, email, push, slack, sandboxes },
    async close() {
      if (closed) return;
      closed = true;
      await closeDeps(deps);
      await github.close();
      await anthropic.close();
      await openai.close();
      rmSync(tmp, { recursive: true, force: true });
    },
  });
}

/**
 * Runs queued jobs until none is ready. Jobs scheduled in the future, and jobs
 * waiting for a retry, aren't run.
 */
export async function runJobsUntilIdle(
  deps: Deps,
  {
    maxRounds = 20,
    only,
  }: {
    maxRounds?: number;
    /** Only these jobs (e.g. a live run's publish jobs); every job by default. */
    only?: (keyof typeof handlers)[];
  } = {},
): Promise<void> {
  const list = only
    ? Object.fromEntries(only.map((name) => [name, handlers[name]]))
    : handlers;
  const taskList = buildTaskList(deps, list);
  const names = Object.keys(list);
  for (let round = 0; round < maxRounds; round++) {
    const { rows } = await deps.pool.query<{ n: string }>(
      `select count(*) as n from graphile_worker.jobs
       where run_at <= now() and locked_at is null and attempts < max_attempts
         and task_identifier = any($1::text[])`,
      [names],
    );
    if (Number(rows[0]?.n ?? 0) === 0) return;
    await runOnce({ pgPool: deps.pool, taskList, logger: quietGraphileLogger });
  }
  throw new Error(
    `runJobsUntilIdle: jobs were still ready after ${maxRounds} rounds`,
  );
}

let signUpCounter = 0;

/**
 * Signs up a user through the API and logs in. Unless `verified === false`, marks the
 * email verified directly in the database. The queued verification email stays unprocessed.
 * Returns the `gx_session=<value>` cookie, the user's uuid and the email.
 */
export async function signUpAndLogIn(
  app: FastifyInstance,
  deps: Deps,
  opts: {
    email?: string;
    password?: string;
    verified?: boolean;
    /** Working hours granted to the user (an `admin` grant); default 1000, 0 for none. */
    grantHours?: number;
  } = {},
): Promise<{ cookie: string; userId: string; email: string }> {
  const email = opts.email ?? `user-${randomBytes(6).toString('hex')}@test.dev`;
  const password = opts.password ?? 'correct horse battery';
  // Each call from its own address, so the per-IP rate limits don't add up across tests.
  const n = ++signUpCounter;
  const remoteAddress = `10.250.${(n >> 8) & 255}.${n & 255}`;

  const signup = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/signup',
    payload: { email, password, acceptedTerms: true },
    remoteAddress,
  });
  if (signup.statusCode !== 201)
    throw new Error(
      `signUpAndLogIn: signup ${signup.statusCode} ${signup.body}`,
    );

  const [user] = await deps.db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  if (!user) throw new Error(`signUpAndLogIn: no user ${email}`);
  if (opts.verified !== false) {
    await deps.db
      .update(users)
      .set({ emailVerifiedAt: deps.clock.now() })
      .where(eq(users.id, user.id));
  }

  const grantHours = opts.grantHours ?? 1000;
  if (grantHours > 0) {
    await withTx(deps.db, (tx) =>
      addGrant(
        tx,
        user.id,
        { kind: 'admin', ms: grantHours * 3_600_000 },
        deps.clock.now(),
      ),
    );
  }

  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password },
    remoteAddress,
  });
  if (login.statusCode !== 200)
    throw new Error(`signUpAndLogIn: login ${login.statusCode} ${login.body}`);
  const session = login.cookies.find((c) => c.name === 'gx_session');
  if (!session) throw new Error('signUpAndLogIn: no gx_session cookie');
  return { cookie: `gx_session=${session.value}`, userId: user.id, email };
}

/** Creates an API key through the API. Returns the full key and its DTO. */
export async function createApiKey(
  app: FastifyInstance,
  cookie: string,
  body: CreateApiKeyBody = { name: 'Test key', expiresIn: 'never' },
): Promise<{ key: string; apiKey: ApiKeyDto }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/api-keys',
    headers: { cookie },
    payload: body,
  });
  if (res.statusCode !== 201)
    throw new Error(`createApiKey: ${res.statusCode} ${res.body}`);
  return res.json();
}

export interface McpResponse {
  status: number;
  /** The JSON-RPC `result` (for `tools/call`: `{ content, structuredContent?, isError? }`). */
  result?: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** The HTTP error body, a JSON-RPC error, or the parsed text of an `isError` tool result. */
  error?: { code: string; message: string; details?: Record<string, unknown> };
}

let mcpRequestId = 0;

/** Sends one JSON-RPC request to `POST /mcp` with the API key (stateless, no `initialize`). */
export async function mcpRequest(
  app: FastifyInstance,
  key: string | null,
  method: string,
  params: Record<string, unknown> = {},
): Promise<McpResponse> {
  const headers: Record<string, string> = {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
  };
  if (key !== null) headers.authorization = `Bearer ${key}`;
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers,
    payload: { jsonrpc: '2.0', id: ++mcpRequestId, method, params },
  });
  const body = res.body ? JSON.parse(res.body) : undefined;
  if (
    res.statusCode >= 400 &&
    body?.error &&
    typeof body.error.code === 'string'
  ) {
    return { status: res.statusCode, error: body.error };
  }
  if (body?.error) {
    return {
      status: res.statusCode,
      error: { code: String(body.error.code), message: body.error.message },
    };
  }
  const result = body?.result;
  if (result?.isError) {
    const text: string = result.content?.[0]?.text ?? '';
    // Our tools answer JSON; the SDK's own errors (unknown tool, invalid arguments) are plain text.
    let error: McpResponse['error'];
    try {
      error = JSON.parse(text);
    } catch {
      error = { code: 'mcp_error', message: text };
    }
    return { status: res.statusCode, result, error };
  }
  return { status: res.statusCode, result };
}

/** Calls an MCP tool with the API key, exactly as given. */
export function mcpCallExact(
  app: FastifyInstance,
  key: string | null,
  tool: string,
  args: Record<string, unknown> = {},
) {
  return mcpRequest(app, key, 'tools/call', { name: tool, arguments: args });
}

/**
 * Calls an MCP tool with the API key. A `start_run` PRD that lacks the sections the heading
 * precheck requires gets them added, so tests can start runs with short PRDs
 * (`mcpCallExact` keeps it as is).
 */
export function mcpCall(
  app: FastifyInstance,
  key: string | null,
  tool: string,
  args: Record<string, unknown> = {},
) {
  const prd = args.prd;
  const complete =
    tool === 'start_run' && typeof prd === 'string' && findMissingSections(prd).length > 0
      ? { ...args, prd: withRequiredSections(prd) }
      : args;
  return mcpCallExact(app, key, tool, complete);
}

/** Lists the MCP tools. */
export function mcpListTools(app: FastifyInstance, key: string | null) {
  return mcpRequest(app, key, 'tools/list');
}

/**
 * A minimal cookie jar for `app.inject`: keeps the latest value per cookie name from each
 * response's `Set-Cookie` and drops cleared ones. Paths are ignored (every cookie is sent).
 */
export class CookieJar {
  private readonly cookies = new Map<string, string>();

  store(res: {
    cookies: Array<{
      name: string;
      value: string;
      expires?: Date;
      maxAge?: number;
    }>;
  }): void {
    for (const c of res.cookies) {
      const cleared =
        c.value === '' ||
        c.maxAge === 0 ||
        (c.expires !== undefined && c.expires.getTime() <= Date.now());
      if (cleared) this.cookies.delete(c.name);
      else this.cookies.set(c.name, c.value);
    }
  }

  /** The `cookie` header, with `extra` (e.g. `gx_session=…`) appended. */
  header(extra?: string): string {
    return [
      ...[...this.cookies].map(([k, v]) => `${k}=${v}`),
      ...(extra ? [extra] : []),
    ].join('; ');
  }
}

let oauthCounter = 0;
export const OAUTH_REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';
export const OAUTH_STATE = 'st123';

/** Registers a public MCP client through `POST /oidc/reg`; returns its `client_id`. */
export async function oauthRegister(
  app: FastifyInstance,
  opts: { clientName?: string; redirectUri?: string } = {},
): Promise<string> {
  const n = ++oauthCounter;
  const res = await app.inject({
    method: 'POST',
    url: '/oidc/reg',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({
      client_name: opts.clientName ?? 'Claude',
      redirect_uris: [opts.redirectUri ?? OAUTH_REDIRECT_URI],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
    remoteAddress: `10.249.${(n >> 8) & 255}.${n & 255}`,
  });
  if (res.statusCode !== 201)
    throw new Error(`oauthRegister: ${res.statusCode} ${res.body}`);
  return res.json().client_id;
}

/** A PKCE pair: a random `code_verifier` and its S256 `code_challenge`. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

/** Path plus query of an absolute or relative URL. */
const pathOf = (url: string) => {
  const u = new URL(url, 'http://local.invalid');
  return u.pathname + u.search;
};

/**
 * `GET /oidc/auth` with PKCE. Returns the raw response (whose cookies are in `jar`) and, when
 * the library sent the browser to an interaction, its `uid`.
 */
export async function oauthAuthorize(
  app: FastifyInstance,
  deps: Deps,
  opts: {
    clientId: string;
    jar: CookieJar;
    challenge?: string | null;
    redirectUri?: string;
    scope?: string;
    resource?: string;
    prompt?: string | null;
  },
): Promise<{
  res: Awaited<ReturnType<FastifyInstance['inject']>>;
  location: string;
  uid: string | undefined;
}> {
  const params: Record<string, string> = {
    response_type: 'code',
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri ?? OAUTH_REDIRECT_URI,
    state: OAUTH_STATE,
    scope: opts.scope ?? 'mcp offline_access',
    resource:
      opts.resource ?? `${deps.config.PUBLIC_API_URL.replace(/\/+$/, '')}/mcp`,
  };
  if (opts.challenge !== null) {
    params.code_challenge = opts.challenge ?? pkcePair().challenge;
    params.code_challenge_method = 'S256';
  }
  const prompt = opts.prompt ?? null;
  if (prompt !== null) params.prompt = prompt;
  const res = await app.inject({
    method: 'GET',
    url: `/oidc/auth?${new URLSearchParams(params)}`,
    headers: { cookie: opts.jar.header() },
  });
  opts.jar.store(res);
  const location = String(res.headers.location ?? '');
  const uid = /\/oidc\/interaction\/([^/?#]+)/.exec(location)?.[1];
  return { res, location, uid };
}

/**
 * Follows redirects (with the jar) while they stay under `/oidc`, starting at `url`. Returns
 * the first `Location` that leaves `/oidc` (normally the client's redirect URI).
 */
export async function oauthFollow(
  app: FastifyInstance,
  deps: Deps,
  url: string,
  jar: CookieJar,
): Promise<string> {
  const api = new URL(deps.config.PUBLIC_API_URL);
  let next = url;
  for (let i = 0; i < 10; i++) {
    const u = new URL(next, api);
    if (u.origin !== api.origin || !u.pathname.startsWith('/oidc')) return next;
    const res = await app.inject({
      method: 'GET',
      url: pathOf(next),
      headers: { cookie: jar.header() },
    });
    jar.store(res);
    const location = res.headers.location;
    if (res.statusCode < 300 || res.statusCode >= 400 || !location)
      throw new Error(`oauthFollow: ${res.statusCode} at ${next}: ${res.body}`);
    next = String(location);
  }
  throw new Error('oauthFollow: too many redirects');
}

/** `POST /oidc/token` with a form body; returns the status and parsed JSON. */
export async function oauthToken(
  app: FastifyInstance,
  form: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const n = ++oauthCounter;
  const res = await app.inject({
    method: 'POST',
    url: '/oidc/token',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(form).toString(),
    remoteAddress: `10.248.${(n >> 8) & 255}.${n & 255}`,
  });
  return { status: res.statusCode, body: res.json() };
}

/**
 * The whole browser flow of an MCP client connecting as the user behind `cookie`: register
 * (unless `clientId` is given), `/oidc/auth` with PKCE, the interaction, Allow when the
 * dashboard is asked (`prompted`), the resume redirects, and the code exchange.
 */
export async function oauthConnect(
  app: FastifyInstance,
  deps: Deps,
  opts: {
    cookie: string;
    clientName?: string;
    redirectUri?: string;
    clientId?: string;
    scope?: string;
  },
): Promise<{
  clientId: string;
  accessToken: string;
  refreshToken: string;
  code: string;
  redirectUri: string;
  /** Whether the interaction sent the user to the dashboard's Allow page. */
  prompted: boolean;
  tokens: Record<string, unknown>;
}> {
  const redirectUri = opts.redirectUri ?? OAUTH_REDIRECT_URI;
  const clientId =
    opts.clientId ??
    (await oauthRegister(app, { clientName: opts.clientName, redirectUri }));
  const { verifier, challenge } = pkcePair();
  const jar = new CookieJar();

  const auth = await oauthAuthorize(app, deps, {
    clientId,
    jar,
    challenge,
    redirectUri,
    scope: opts.scope,
  });
  if (!auth.uid)
    throw new Error(
      `oauthConnect: /oidc/auth ${auth.res.statusCode} → ${auth.location} ${auth.res.body}`,
    );

  const interaction = await app.inject({
    method: 'GET',
    url: `/oidc/interaction/${auth.uid}`,
    headers: { cookie: jar.header(opts.cookie) },
  });
  jar.store(interaction);
  const location = String(interaction.headers.location ?? '');
  const appUrl = deps.config.APP_URL.replace(/\/+$/, '');
  let resume: string;
  let prompted = false;
  if (location === `${appUrl}/connect/${auth.uid}`) {
    prompted = true;
    const confirm = await app.inject({
      method: 'POST',
      url: `/oidc/interaction/${auth.uid}/confirm`,
      headers: { cookie: jar.header(opts.cookie) },
    });
    jar.store(confirm);
    if (confirm.statusCode !== 200)
      throw new Error(
        `oauthConnect: confirm ${confirm.statusCode} ${confirm.body}`,
      );
    resume = confirm.json().redirectTo;
  } else if (location.includes(`/oidc/auth/${auth.uid}`)) {
    resume = location;
  } else {
    throw new Error(
      `oauthConnect: interaction ${interaction.statusCode} → ${location} ${interaction.body}`,
    );
  }

  const callback = await oauthFollow(app, deps, resume, jar);
  if (!callback.startsWith(redirectUri))
    throw new Error(`oauthConnect: ended at ${callback}`);
  const params = new URL(callback).searchParams;
  const code = params.get('code');
  if (!code || params.get('state') !== OAUTH_STATE)
    throw new Error(`oauthConnect: bad callback ${callback}`);

  const token = await oauthToken(app, {
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    client_id: clientId,
    resource: `${deps.config.PUBLIC_API_URL.replace(/\/+$/, '')}/mcp`,
  });
  if (token.status !== 200)
    throw new Error(
      `oauthConnect: token ${token.status} ${JSON.stringify(token.body)}`,
    );
  return {
    clientId,
    accessToken: String(token.body.access_token),
    refreshToken: String(token.body.refresh_token),
    code,
    redirectUri,
    prompted,
    tokens: token.body,
  };
}

/** `POST /oidc/token` with `grant_type=refresh_token`; returns the status and parsed JSON. */
export function oauthRefresh(
  app: FastifyInstance,
  opts: { clientId: string; refreshToken: string },
): Promise<{ status: number; body: Record<string, unknown> }> {
  return oauthToken(app, {
    grant_type: 'refresh_token',
    refresh_token: opts.refreshToken,
    client_id: opts.clientId,
  });
}
