import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { JWK } from 'jose';
import * as webpush from 'web-push';
import { z } from 'zod';
import {
  missingProductionCapabilities,
  sandboxCapabilities,
} from './providers/sandbox/types.js';

const url = () => z.string().url();
const optional = () =>
  z
    .string()
    .optional()
    .transform((v) => (v === '' ? undefined : v));

const bool = (def: 'true' | 'false') =>
  z
    .enum(['true', 'false', '1', '0', ''])
    .default(def)
    .transform((v) => (v === '' ? def === 'true' : v === 'true' || v === '1'));

export const GOOGLE_DEV_CLIENT_ID = 'gx-dev-google-client-id';
export const GOOGLE_DEV_CLIENT_SECRET = 'gx-dev-google-client-secret';
/** The fake GitHub's OAuth client (`pnpm dev`); refused in production. */
export const GITHUB_DEV_CLIENT_ID = 'gx-dev-client-id';
export const GITHUB_DEV_CLIENT_SECRET = 'gx-dev-client-secret';

const EnvSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  /** Server logs also go to a daily file in this folder (`server.<date>.log`); empty: stdout only. */
  LOG_DIR: z.string().default('.data/logs'),
  /** Days of log files kept in `LOG_DIR`. */
  LOG_KEEP_DAYS: z.coerce.number().int().positive().default(14),
  ROLE: z.enum(['api', 'worker', 'egress', 'all']).default('all'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgres://postgres:postgres@localhost:5433/gx'),
  /** `false` on Fly: the release command (`node dist/migrate.js`) migrates before machines start. */
  MIGRATE_ON_START: bool('true'),
  /** Extra origins allowed to call `/api/*` with credentials, comma-separated. `APP_URL` always is. */
  CORS_ORIGINS: z.string().default(''),
  APP_URL: url().default('http://localhost:4200'),
  /**
   * Where the client's address comes from; per-IP rate limits key on it. Unset (dev, tests): the
   * socket's address, and `X-Forwarded-For` is ignored. `fly`: the `Fly-Client-IP` header, which
   * Fly's proxy sets on every request. `openshift`: the right-most `X-Forwarded-For` entry, the
   * one OpenShift's router writes. Only set it when every request reaches the server
   * through that proxy, or clients can pick their own address.
   */
  TRUST_PROXY: z
    .enum(['', 'false', 'fly', 'openshift'])
    .default('')
    .transform((v) =>
      v === 'fly' || v === 'openshift' ? (v as 'fly' | 'openshift') : undefined,
    ),
  /**
   * `false`: the per-IP rate limits are off. Only the e2e suite's server sets it (every test signs
   * up from 127.0.0.1, past the 5 signups an hour); ignored in production.
   */
  RATE_LIMITS: bool('true'),
  PUBLIC_API_URL: url().default('http://localhost:3000'),
  /**
   * The API as the sandbox sees it (`GX_API_URL`). On OpenShift the sandboxes reach only
   * the server, so it's the server's service, `http://gx-gateway.gx.svc:3000`.
   * Unset: `PUBLIC_API_URL`.
   */
  SANDBOX_API_URL: optional().pipe(url().optional()),
  JWT_SECRET: optional().pipe(
    z.string().min(32, 'JWT_SECRET must be at least 32 characters').optional(),
  ),
  MASTER_KEYS: optional(),
  /** The OAuth server's signing keys (`/oidc`): a private JWKS as JSON, `{"keys":[…]}`. */
  OIDC_JWKS: optional(),
  MASTER_KEY_VERSION: z.coerce.number().int().positive().default(1),
  EMAIL_MODE: z.enum(['console', 'resend']).default('console'),
  /**
   * `true`: production starts with `EMAIL_MODE=console`, with a warning at every start. For a private
   * self-hosted server whose operator reads `EMAIL_OUTBOX_FILE`: no user ever gets an email.
   */
  ALLOW_CONSOLE_EMAIL: bool('false'),
  EMAIL_OUTBOX_FILE: z.string().default('.data/outbox.jsonl'),
  RESEND_API_KEY: optional(),
  EMAIL_FROM: z.string().default('gx Cloud <noreply@gx.localhost>'),
  /**
   * Invite-only sign-up. Set: every new account waits until this address approves it from the
   * email it gets once the account's email is verified. Unset (empty): anyone can sign up, and
   * accounts still waiting are let in.
   */
  SIGNUP_APPROVAL_EMAIL: optional().pipe(z.string().email().optional()),
  /**
   * Emails that skip the approval while `SIGNUP_APPROVAL_EMAIL` is set, comma-separated:
   * `ana@example.com`, or `*@example.com` for a whole domain. Case is ignored.
   */
  SIGNUP_ALLOWLIST: z.string().default(''),
  GITHUB_MODE: z.enum(['fake', 'real']).default('fake'),
  GITHUB_CLIENT_ID: z.string().default(GITHUB_DEV_CLIENT_ID),
  GITHUB_CLIENT_SECRET: z.string().default(GITHUB_DEV_CLIENT_SECRET),
  /** Google sign-in: `off` hides it, `fake` is a local round trip, `real` talks to Google. */
  GOOGLE_MODE: z.enum(['off', 'fake', 'real']).default('fake'),
  GOOGLE_CLIENT_ID: z.string().default(GOOGLE_DEV_CLIENT_ID),
  GOOGLE_CLIENT_SECRET: z.string().default(GOOGLE_DEV_CLIENT_SECRET),
  /** Where the repos are. `gitlab`: a GitLab server at `GITLAB_URL`, instead of GitHub. */
  GIT_HOST: z.enum(['github', 'gitlab']).default('github'),
  GITLAB_URL: url().default('https://gitlab.com'),
  /** The GitLab OAuth application, with the `api` scope and GitHub's callback URL. */
  GITLAB_CLIENT_ID: z.string().default(''),
  GITLAB_CLIENT_SECRET: z.string().default(''),
  GITHUB_API_URL: url().default('https://api.github.com'),
  GITHUB_WEB_URL: url().default('https://github.com'),
  ANTHROPIC_API_URL: url().default('https://api.anthropic.com'),
  /**
   * The model every Claude run uses, whatever the user picked: for an `ANTHROPIC_API_URL` that
   * serves a model of its own (an internal server that speaks Anthropic's Messages API). Keys then
   * have no fixed format, and Claude subscriptions are off.
   */
  AI_MODEL: optional(),
  /** The OpenAI API the gateway forwards Codex runs' calls to. */
  OPENAI_API_URL: url().default('https://api.openai.com/v1'),
  SANDBOX_PROVIDER: z.enum(['local', 'docker', 'openshift']).default('local'),
  SANDBOX_ROOT: z.string().default('.data/sandboxes'),
  /**
   * Dev and tests: `none` makes the local provider unable to pause, as OpenShift pods (R4), so the
   * no-pause flow (main sandbox kept running, slice and demo sandboxes cold-paused) runs locally.
   * Refused in production.
   */
  LOCAL_SANDBOX_PAUSE: z.enum(['freeze', 'none']).default('freeze'),
  /** The CPU of main and demo sandboxes, in units of 1/1024 vCPU (2048 = 2 vCPU). */
  SANDBOX_CPU: z.coerce.number().int().positive().default(2048),
  /** The memory of main and demo sandboxes, in MiB. */
  SANDBOX_MEMORY_MB: z.coerce.number().int().positive().default(4096),
  /**
   * The CPU of slice sandboxes, in units of 1/1024 vCPU. A slice sandbox runs several agents at
   * once, each with its own typecheck and tests, so it is bigger than the main sandbox.
   */
  SLICE_SANDBOX_CPU: z.coerce.number().int().positive().default(4096),
  /** The memory of slice sandboxes, in MiB. At 4 GB, three agents filled it and slowed to a crawl. */
  SLICE_SANDBOX_MEMORY_MB: z.coerce.number().int().positive().default(16384),
  /** Every sandbox's disk, in GiB (20–200). */
  SANDBOX_DISK_GB: z.coerce.number().int().min(20).max(200).default(20),
  /**
   * `true`: production starts with a provider that lacks a required capability (VM isolation,
   * enforced egress, enforced lifetime), with a warning at every start. Never set it lightly.
   */
  ALLOW_UNSAFE_SANDBOXES: bool('false'),
  /**
   * Local development only: a long-lived Claude login from `claude setup-token`. Claude
   * subscription runs then skip the sign-in, and their main sandbox uses this login. Production
   * refuses to start with it set.
   */
  CLAUDE_CODE_OAUTH_TOKEN: z.string().min(1).optional(),
  /** A sandbox that hasn't reported for this long is checked with the provider (PRD 7.13). */
  DEAD_SANDBOX_AFTER_SECONDS: z.coerce.number().positive().default(120),
  /** A sandbox that never said hello this long after it was created is checked too. */
  SANDBOX_BOOT_TIMEOUT_SECONDS: z.coerce.number().positive().default(300),
  /**
   * After this process boots, the watchdog doesn't trip `silent`, `exited`, `hello_timeout`,
   * `relay_down`, `no_worker` or `slice_no_worker`: a deploy's downtime replaces no sandbox.
   */
  BOOT_GRACE_SECONDS: z.coerce.number().min(0).default(180),
  /** A building slice without a live sandbox for this long is started again (`slice_no_worker`). */
  SLICE_NO_WORKER_GRACE_SECONDS: z.coerce.number().positive().default(120),
  /** A task in progress for longer than this writes one `task_long_running` warning. */
  TASK_WARN_AFTER_MINUTES: z.coerce.number().positive().default(120),
  /** Recoveries a run gets; the next failure ends it `failed` (`recovery_failed`). */
  MAX_RECOVERIES: z.coerce.number().int().min(0).default(2),
  /** At most this many sandboxes (creating, running or paused) exist at once (R5); `0`: no cap. */
  MAX_SANDBOXES: z.coerce.number().int().min(0).default(20),
  /**
   * At most this many slice sandboxes run at once in one run; `0`: no cap. Config only for now:
   * the cost model assumes 3, and slice scheduling does not read it yet.
   */
  SLICE_SANDBOXES_PER_RUN: z.coerce.number().int().min(0).default(3),
  /** What one sandbox hour costs us, in USD. Config only for now: the cost report will read it. */
  SANDBOX_HOUR_USD: z.coerce.number().min(0).default(0.0987),
  /** A new run's first sandbox is admitted only while more than this many slots are free. */
  SANDBOX_NEW_RUN_HEADROOM: z.coerce.number().int().min(0).default(2),
  /** The runner image for `SANDBOX_PROVIDER=docker`, built with `pnpm sandbox:image`. */
  DOCKER_IMAGE: z.string().default('gx-runner:dev'),
  /** How a docker sandbox reaches this machine; `localhost` URLs in its env are rewritten to it. */
  DOCKER_HOST_ALIAS: z.string().default('host.docker.internal'),
  /** The Docker daemon the docker CLI talks to; required in production (the self-hosted Docker host). */
  DOCKER_HOST: optional(),
  /** The runner image of sandbox pods, required with `SANDBOX_PROVIDER=openshift`. */
  OPENSHIFT_SANDBOX_IMAGE: optional(),
  /** The project sandbox pods run in. Its network policies are what limits their traffic. */
  OPENSHIFT_SANDBOX_NAMESPACE: z.string().min(1).default('gx-sandboxes'),
  /** The sandbox pods' service account, which has no permissions. */
  OPENSHIFT_SANDBOX_SERVICE_ACCOUNT: z.string().min(1).default('gx-sandbox'),
  /**
   * The pods' runtime class. `kata` (the OpenShift sandboxed containers operator) runs each sandbox
   * in its own VM, which production requires unless `ALLOW_UNSAFE_SANDBOXES=true`. Unset: plain pods.
   */
  OPENSHIFT_SANDBOX_RUNTIME_CLASS: optional(),
  /**
   * A ConfigMap in the sandboxes' project with the organization's CA certificates
   * (`ca-bundle.crt`). Sandboxes then trust them.
   */
  OPENSHIFT_SANDBOX_CA_CONFIGMAP: optional(),
  /** More variables for every sandbox, as a JSON object of strings, e.g. `{"npm_config_registry":"https://…"}`. No secrets: any code in a sandbox can read them. */
  SANDBOX_ENV: optional().transform((raw, ctx) => {
    if (raw === undefined) return {};
    try {
      return z
        .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string())
        .parse(JSON.parse(raw));
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: 'must be a JSON object of strings.',
      });
      return z.NEVER;
    }
  }),
  OBJECT_STORE: z.enum(['fs', 's3']).default('fs'),
  STORAGE_DIR: z.string().default('.data/storage'),
  /**
   * An S3-compatible endpoint, e.g. Cloudflare R2's. Unset: AWS S3 in `S3_REGION`, with the
   * default credential chain unless the keys are set.
   */
  S3_ENDPOINT: optional().pipe(url().optional()),
  /** R2 uses `auto`; AWS S3 (no `S3_ENDPOINT`) needs the bucket's region. */
  S3_REGION: z.string().default('auto'),
  S3_BUCKET: optional(),
  /** Static keys, both or neither. Unset: the default AWS credential chain. */
  S3_ACCESS_KEY_ID: optional(),
  S3_SECRET_ACCESS_KEY: optional(),
  EGRESS_PUBLIC_URL: url().default('http://localhost:8080'),
  EGRESS_PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  EGRESS_PROXY_PORT: z.coerce.number().int().min(0).max(65535).default(8081),
  /**
   * The CONNECT proxy as the sandbox sees it, e.g. `https://gx-cloud.fly.dev:8444` behind Fly's TLS.
   * Unset: `http://<EGRESS_PUBLIC_URL host>:<EGRESS_PROXY_PORT>`.
   */
  EGRESS_PROXY_PUBLIC_URL: optional().pipe(url().optional()),
  /** Lets the CONNECT proxy reach private addresses (tests and local dev only). */
  EGRESS_ALLOW_PRIVATE: bool('false'),
  /**
   * Hosts inside the organization that every sandbox may reach, although their addresses are private:
   * `host` or `host:port`, comma-separated (an internal package registry). Any code in a sandbox
   * can reach them.
   */
  INTERNAL_HOSTS: z
    .string()
    .default('')
    .transform((s) =>
      s
        .split(',')
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean),
    ),
  VAPID_PUBLIC_KEY: optional(),
  VAPID_PRIVATE_KEY: optional(),
  VAPID_SUBJECT: z.string().default('mailto:support@gx.localhost'),
  ENGINE: z.enum(['fake', 'real']).default('fake'),
  /** `ENGINE=fake`: passed to the runner, where a fake Codex sign-in finishes once `<dir>/<runId>.done` exists. */
  FAKE_SIGN_IN_DIR: optional(),
  /** Slack routes and the Slack delivery channel; off until Slack is supported again (PRD 7.6). */
  SLACK_ENABLED: bool('false'),
  /** Codex as a run provider; off until it's ready. */
  FEATURE_CODEX: bool('false'),
});

type Env = z.infer<typeof EnvSchema>;

export type Config = Omit<
  Env,
  | 'JWT_SECRET'
  | 'OIDC_JWKS'
  | 'MASTER_KEYS'
  | 'VAPID_PUBLIC_KEY'
  | 'VAPID_PRIVATE_KEY'
> & {
  JWT_SECRET: string;
  /** The OAuth server's private signing keys. */
  OIDC_JWKS: { keys: JWK[] };
  /** Master encryption keys by version (32 bytes each). */
  MASTER_KEYS: Map<number, Buffer>;
  VAPID_PUBLIC_KEY: string;
  VAPID_PRIVATE_KEY: string;
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function parseMasterKeys(raw: string): Map<number, Buffer> {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new ConfigError(
      'MASTER_KEYS must be a JSON object like {"1": "<base64 of 32 bytes>"}.',
    );
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new ConfigError(
      'MASTER_KEYS must be a JSON object like {"1": "<base64 of 32 bytes>"}.',
    );
  }
  const keys = new Map<number, Buffer>();
  for (const [version, value] of Object.entries(obj)) {
    const v = Number(version);
    if (!Number.isInteger(v) || v <= 0)
      throw new ConfigError(
        `MASTER_KEYS: "${version}" isn't a positive integer version.`,
      );
    const key =
      typeof value === 'string'
        ? Buffer.from(value, 'base64')
        : Buffer.alloc(0);
    if (key.length !== 32)
      throw new ConfigError(
        `MASTER_KEYS: key version ${v} must be base64 of exactly 32 bytes.`,
      );
    keys.set(v, key);
  }
  if (keys.size === 0)
    throw new ConfigError('MASTER_KEYS must hold at least one key.');
  return keys;
}

export function generateMasterKeysJson(version = 1): string {
  return JSON.stringify({ [version]: randomBytes(32).toString('base64') });
}

const OIDC_JWKS_INVALID =
  'OIDC_JWKS must be a JSON object like {"keys":[…]} with at least one private key.';

function parseOidcJwks(raw: string): { keys: JWK[] } {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new ConfigError(OIDC_JWKS_INVALID);
  }
  const keys = (obj as { keys?: unknown } | null)?.keys;
  if (
    !Array.isArray(keys) ||
    keys.length === 0 ||
    !keys.every(
      (k) =>
        k &&
        typeof k === 'object' &&
        typeof (k as JWK).kty === 'string' &&
        typeof (k as JWK).d === 'string',
    )
  ) {
    throw new ConfigError(OIDC_JWKS_INVALID);
  }
  return { keys: keys as JWK[] };
}

/** A private JWKS with one new RS256 signing key, as JSON (for `OIDC_JWKS`). */
export function generateOidcJwksJson(): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = privateKey.export({ format: 'jwk' });
  return JSON.stringify({
    keys: [{ ...jwk, kid: randomUUID(), alg: 'RS256', use: 'sig' }],
  });
}

/** The names of every environment variable the server reads. */
export const CONFIG_KEYS = Object.keys(EnvSchema.shape) as Array<keyof Env>;

/** The git host's website, without a trailing slash. */
export const gitWebUrl = (
  c: Pick<Config, 'GIT_HOST' | 'GITHUB_WEB_URL' | 'GITLAB_URL'>,
): string =>
  (c.GIT_HOST === 'gitlab' ? c.GITLAB_URL : c.GITHUB_WEB_URL).replace(
    /\/+$/,
    '',
  );

/** `APP_URL` plus `CORS_ORIGINS`, as origins (no trailing slash). */
export function corsOrigins(
  config: Pick<Config, 'APP_URL' | 'CORS_ORIGINS'>,
): string[] {
  const list = [config.APP_URL, ...config.CORS_ORIGINS.split(',')]
    .map((o) => o.trim())
    .filter(Boolean);
  return [...new Set(list.map((o) => new URL(o).origin))];
}

/** The redirect URI Google sends the browser back to: `${PUBLIC_API_URL}/api/v1/auth/google/callback`. */
export const googleRedirectUri = (c: { PUBLIC_API_URL: string }): string =>
  `${c.PUBLIC_API_URL.replace(/\/$/, '')}/api/v1/auth/google/callback`;

const unsafeSandboxesMessage = (provider: string, missing: string[]) =>
  `SANDBOX_PROVIDER=${provider} is missing the sandbox capabilities production requires: ${missing.join(', ')} (isolation must be 'vm', enforcesEgress and enforcesLifetime true).`;

/**
 * What would make production fall back to fakes or development behaviour, one line per setting.
 * Production is `NODE_ENV=production`, which the server image sets (apps/server/Dockerfile);
 * `pnpm dev` and the tests run as development and test, where none of this is checked.
 */
export function productionProblems(e: Env): string[] {
  const problems: string[] = [];
  const add = (msg: string) => problems.push(msg);

  if (!e.JWT_SECRET) add('JWT_SECRET is required (at least 32 characters).');
  if (!e.MASTER_KEYS) add('MASTER_KEYS is required.');
  if (!e.OIDC_JWKS) add('OIDC_JWKS must be set: a private JWKS as JSON.');

  if (e.ENGINE === 'fake')
    add('ENGINE=fake runs fake agents instead of real ones: set ENGINE=real.');
  if (e.GITHUB_MODE === 'fake')
    add('GITHUB_MODE=fake talks to a fake GitHub: set GITHUB_MODE=real.');
  if (e.GIT_HOST === 'gitlab') {
    for (const key of ['GITLAB_CLIENT_ID', 'GITLAB_CLIENT_SECRET'] as const)
      if (!e[key]) add(`${key} is required when GIT_HOST=gitlab.`);
  }
  for (const [key, dev, what] of [
    ['GITHUB_CLIENT_ID', GITHUB_DEV_CLIENT_ID, 'client ID'],
    ['GITHUB_CLIENT_SECRET', GITHUB_DEV_CLIENT_SECRET, 'client secret'],
  ] as const) {
    if (e.GIT_HOST === 'github' && (!e[key] || e[key] === dev))
      add(
        `${key} is the development value: set the GitHub OAuth app's ${what}.`,
      );
  }
  if (e.EMAIL_MODE === 'console' && !e.ALLOW_CONSOLE_EMAIL)
    add(
      'EMAIL_MODE=console writes emails to a local file and sends none: set EMAIL_MODE=resend, or ALLOW_CONSOLE_EMAIL=true on a private self-hosted server.',
    );
  if (e.GOOGLE_MODE === 'fake')
    add(
      'GOOGLE_MODE=fake accepts forged identities: set GOOGLE_MODE=off or real.',
    );
  if (e.EGRESS_ALLOW_PRIVATE)
    add(
      'EGRESS_ALLOW_PRIVATE=true lets sandboxes reach private addresses (tests and local dev only): unset it.',
    );
  if (e.LOCAL_SANDBOX_PAUSE === 'none')
    add(
      'LOCAL_SANDBOX_PAUSE=none is for development and tests only: unset it.',
    );
  if (e.CLAUDE_CODE_OAUTH_TOKEN)
    add(
      'CLAUDE_CODE_OAUTH_TOKEN gives every Claude subscription run one stored login (local development only): unset it.',
    );
  if (e.SANDBOX_PROVIDER === 'docker' && !e.DOCKER_HOST)
    add(
      'DOCKER_HOST is required when SANDBOX_PROVIDER=docker (the self-hosted Docker host).',
    );

  const missing = missingProductionCapabilities(sandboxCapabilities(e));
  if (missing.length > 0 && !e.ALLOW_UNSAFE_SANDBOXES)
    add(
      `${unsafeSandboxesMessage(e.SANDBOX_PROVIDER, missing)} Set ALLOW_UNSAFE_SANDBOXES=true to run with unsafe sandboxes anyway.`,
    );

  return problems;
}

/** Parses the environment. Throws `ConfigError` with a clear message when it's invalid. */
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map(
      (i) => `  ${i.path.join('.')}: ${i.message}`,
    );
    throw new ConfigError(`Invalid configuration:\n${lines.join('\n')}`);
  }
  const e = parsed.data;
  const production = e.NODE_ENV === 'production';
  const warn = (msg: string) => {
    if (e.NODE_ENV !== 'test') console.warn(`[config] ${msg}`);
  };

  if (production) {
    const problems = productionProblems(e);
    if (problems.length > 0)
      throw new ConfigError(
        [
          `Refusing to start in production (NODE_ENV=production): ${problems.length} setting${problems.length > 1 ? 's' : ''} would fall back to fakes or development defaults.`,
          ...problems.map((p) => `  - ${p}`),
        ].join('\n'),
      );
  }

  let jwtSecret = e.JWT_SECRET;
  if (!jwtSecret) {
    jwtSecret = randomBytes(32).toString('base64url');
    warn(
      'JWT_SECRET is not set; generated a random one. Sessions end when the server restarts.',
    );
  }

  let masterKeysRaw = e.MASTER_KEYS;
  if (!masterKeysRaw) {
    masterKeysRaw = generateMasterKeysJson(e.MASTER_KEY_VERSION);
    warn(
      'MASTER_KEYS is not set; generated a random key. Encrypted values are unreadable after a restart.',
    );
  }
  const masterKeys = parseMasterKeys(masterKeysRaw);
  if (!masterKeys.has(e.MASTER_KEY_VERSION)) {
    throw new ConfigError(
      `MASTER_KEY_VERSION ${e.MASTER_KEY_VERSION} has no key in MASTER_KEYS.`,
    );
  }

  let oidcJwksRaw = e.OIDC_JWKS;
  if (!oidcJwksRaw) {
    oidcJwksRaw = generateOidcJwksJson();
    warn(
      'OIDC_JWKS is not set; generated a signing key. OAuth ID tokens issued before a restart no longer verify.',
    );
  }
  const oidcJwks = parseOidcJwks(oidcJwksRaw);

  let vapidPublic = e.VAPID_PUBLIC_KEY;
  let vapidPrivate = e.VAPID_PRIVATE_KEY;
  if (!vapidPublic || !vapidPrivate) {
    if (production)
      warn(
        'VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY are not set; generated keys, push subscriptions break on restart.',
      );
    const keys = webpush.generateVAPIDKeys();
    vapidPublic = keys.publicKey;
    vapidPrivate = keys.privateKey;
  }

  if (e.GOOGLE_MODE === 'real') {
    for (const [key, dev] of [
      ['GOOGLE_CLIENT_ID', GOOGLE_DEV_CLIENT_ID],
      ['GOOGLE_CLIENT_SECRET', GOOGLE_DEV_CLIENT_SECRET],
    ] as const) {
      if (!e[key] || e[key] === dev)
        throw new ConfigError(
          `${key} is required when GOOGLE_MODE=real (the OAuth client's value from the Google Cloud console).`,
        );
    }
  }

  if (e.EMAIL_MODE === 'resend' && !e.RESEND_API_KEY) {
    throw new ConfigError('RESEND_API_KEY is required when EMAIL_MODE=resend.');
  }

  if (e.SANDBOX_PROVIDER === 'openshift' && !e.OPENSHIFT_SANDBOX_IMAGE) {
    throw new ConfigError(
      'OPENSHIFT_SANDBOX_IMAGE is required when SANDBOX_PROVIDER=openshift.',
    );
  }

  if (production && e.EMAIL_MODE === 'console') {
    // productionProblems refused it unless ALLOW_CONSOLE_EMAIL=true.
    warn(
      `ALLOW_CONSOLE_EMAIL=true: no email is sent. Emails, with their sign-up and reset links, are written to ${e.EMAIL_OUTBOX_FILE}.`,
    );
  }

  if (production) {
    // productionProblems refused these unless ALLOW_UNSAFE_SANDBOXES=true.
    const missing = missingProductionCapabilities(sandboxCapabilities(e));
    if (missing.length > 0)
      warn(
        `ALLOW_UNSAFE_SANDBOXES=true: running with unsafe sandboxes. ${unsafeSandboxesMessage(e.SANDBOX_PROVIDER, missing)}`,
      );
  }

  if (e.OBJECT_STORE === 's3') {
    if (!e.S3_BUCKET)
      throw new ConfigError('S3_BUCKET is required when OBJECT_STORE=s3.');
    if (!e.S3_ACCESS_KEY_ID !== !e.S3_SECRET_ACCESS_KEY) {
      throw new ConfigError(
        'S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY go together: set both, or neither to use the default AWS credentials.',
      );
    }
    if (!e.S3_ENDPOINT && e.S3_REGION === 'auto') {
      throw new ConfigError(
        "Set S3_REGION to the bucket's AWS region when S3_ENDPOINT is unset (auto is only for R2).",
      );
    }
  }

  return {
    ...e,
    JWT_SECRET: jwtSecret,
    OIDC_JWKS: oidcJwks,
    MASTER_KEYS: masterKeys,
    VAPID_PUBLIC_KEY: vapidPublic,
    VAPID_PRIVATE_KEY: vapidPrivate,
  };
}
