import { gitWebUrl } from './config.js';
import { setGitHost } from '@graph-execution-cloud/contracts';
import { createDb, type Db } from '@graph-execution-cloud/db';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { Config } from './config.js';
import { systemClock, type Clock } from './lib/clock.js';
import { createCrypto, setProcessCrypto } from './lib/crypto.js';
import { createListener, type PgListener } from './lib/listener.js';
import { createServerLogger } from './lib/logger.js';
import { setRunEventLogger } from './modules/events/service.js';
import {
  createSignInRelay,
  type SignInRelay,
} from './modules/sign-in/relay.js';
import {
  HttpAnthropicClient,
  type AnthropicClient,
} from './providers/anthropic/index.js';
import {
  ConsoleEmailSender,
  ResendEmailSender,
  type EmailSender,
} from './providers/email/index.js';
import {
  HttpGitHubClient,
  type GitHubClient,
} from './providers/github/index.js';
import { setTokenRefresher } from './modules/github/service.js';
import { createTokenRefresher } from './modules/github/token-refresh.js';
import { HttpGitLabClient } from './providers/gitlab/index.js';
import {
  HttpOpenAIClient,
  type OpenAIClient,
} from './providers/openai/index.js';
import { WebPushSender, type PushSender } from './providers/push/index.js';
import {
  DockerSandboxProvider,
  toHostAlias,
} from './providers/sandbox/docker.js';
import { inClusterApi } from './providers/sandbox/kube-api.js';
import { OpenShiftSandboxProvider } from './providers/sandbox/openshift.js';
import {
  LocalSandboxProvider,
  type SandboxProvider,
} from './providers/sandbox/index.js';
import {
  FakeGoogleClient,
  HttpGoogleClient,
  type GoogleClient,
} from './providers/google/index.js';
import { FetchSlackSender, type SlackSender } from './providers/slack/index.js';
import {
  FsObjectStore,
  S3ObjectStore,
  type ObjectStore,
} from './providers/store/index.js';
import { createJobs, type Jobs } from './worker/jobs.js';
import { RelayHub } from './egress/relay.js';

export interface Deps {
  config: Config;
  db: Db;
  pool: pg.Pool;
  clock: Clock;
  jobs: Jobs;
  email: EmailSender;
  github: GitHubClient;
  /** In `off` mode this is the fake; the routes check `GOOGLE_MODE`. */
  google: GoogleClient;
  sandboxes: SandboxProvider;
  store: ObjectStore;
  /** Only checks keys; agents call Claude through the gateway. */
  anthropic: AnthropicClient;
  /** Only checks keys; Codex calls OpenAI through the gateway. */
  openai: OpenAIClient;
  push: PushSender;
  slack: SlackSender;
  logger: FastifyBaseLogger;
  crypto: ReturnType<typeof createCrypto>;
  /** One dedicated connection listening on `run_events`, `runner_commands`, `sign_in_codes` and `sign_in_code_acks`. */
  listener: PgListener;
  /**
   * Wakes the instance holding the runner's poll when a sign-in code was pasted, and passes the
   * runner's answer back. The code is stored encrypted in `sign_in_codes`, deleted when the
   * runner takes it, or after 10 minutes.
   */
  signInRelay: SignInRelay;
  /** The login relay's tunnels (R6): held by the gateway; the watchdog probes them (`probeRelay`). */
  relay: RelayHub;
  /** When this process booted, on `clock`: the watchdog's boot grace counts from it (`BOOT_GRACE_SECONDS`). */
  bootedAt: Date;
}

function createSandboxProvider(config: Config): SandboxProvider {
  if (config.SANDBOX_PROVIDER === 'local')
    return new LocalSandboxProvider(config.SANDBOX_ROOT, {
      pause: config.LOCAL_SANDBOX_PAUSE,
    });
  if (config.SANDBOX_PROVIDER === 'openshift')
    return new OpenShiftSandboxProvider({
      namespace: config.OPENSHIFT_SANDBOX_NAMESPACE,
      // `loadConfig` already refused openshift mode without it.
      image: config.OPENSHIFT_SANDBOX_IMAGE!,
      serviceAccount: config.OPENSHIFT_SANDBOX_SERVICE_ACCOUNT,
      runtimeClass: config.OPENSHIFT_SANDBOX_RUNTIME_CLASS,
      caConfigMap: config.OPENSHIFT_SANDBOX_CA_CONFIGMAP,
      logDir: config.SANDBOX_ROOT,
      api: inClusterApi(),
    });
  return new DockerSandboxProvider({
    image: config.DOCKER_IMAGE,
    logDir: config.SANDBOX_ROOT,
    hostAlias: config.DOCKER_HOST_ALIAS,
  });
}

function createStore(config: Config, clock: Clock): ObjectStore {
  if (config.OBJECT_STORE === 's3') {
    // `loadConfig` already refused s3 mode without a bucket.
    return new S3ObjectStore({
      endpoint: config.S3_ENDPOINT,
      bucket: config.S3_BUCKET!,
      region: config.S3_REGION,
      accessKeyId: config.S3_ACCESS_KEY_ID,
      secretAccessKey: config.S3_SECRET_ACCESS_KEY,
    });
  }
  return new FsObjectStore({
    dir: config.STORAGE_DIR,
    // The runner's presigned URLs: a docker sandbox reaches this machine by its alias, and an
    // OpenShift one only by the server's service (`SANDBOX_API_URL`).
    publicUrl:
      config.SANDBOX_PROVIDER === 'docker'
        ? toHostAlias(config.PUBLIC_API_URL, config.DOCKER_HOST_ALIAS)
        : (config.SANDBOX_API_URL ?? config.PUBLIC_API_URL),
    // The browser's (the demo player): neither of those resolves there.
    browserUrl: config.PUBLIC_API_URL,
    signingKey: config.JWT_SECRET,
    now: () => clock.now(),
  });
}

/** Builds the Deps from the config. Any part can be replaced (tests use this). */
export async function createDeps(
  config: Config,
  overrides: Partial<Deps> = {},
): Promise<Deps> {
  // Tests log to memory: no file.
  const logger =
    overrides.logger ??
    (await createServerLogger(config.LOG_LEVEL, {
      dir: config.NODE_ENV === 'test' ? '' : config.LOG_DIR,
      keepDays: config.LOG_KEEP_DAYS,
    }));
  setRunEventLogger(logger);
  const clock = overrides.clock ?? systemClock;
  const { db, pool } =
    overrides.db && overrides.pool
      ? { db: overrides.db, pool: overrides.pool }
      : createDb(config.DATABASE_URL);
  pool.on('error', (err) => logger.error({ err }, 'postgres pool error'));

  const email =
    overrides.email ??
    (config.EMAIL_MODE === 'resend'
      ? new ResendEmailSender(config.RESEND_API_KEY!, config.EMAIL_FROM)
      : new ConsoleEmailSender(config.EMAIL_OUTBOX_FILE, logger));

  const crypto = overrides.crypto ?? createCrypto(config);
  setProcessCrypto(crypto);

  const listener =
    overrides.listener ??
    createListener(config.DATABASE_URL, {
      onError: (err) => logger.warn({ err }, 'postgres listener error'),
    });

  setGitHost({ kind: config.GIT_HOST, url: gitWebUrl(config) });
  // GITHUB_MODE only changes the URLs: both modes talk HTTP to a GitHub (real or fake).
  const github: GitHubClient =
    overrides.github ??
    (config.GIT_HOST === 'gitlab'
      ? new HttpGitLabClient(config)
      : new HttpGitHubClient(config));
  const jobs = overrides.jobs ?? createJobs();
  setTokenRefresher(
    github.refreshToken
      ? createTokenRefresher({
          config,
          db,
          crypto,
          github,
          clock,
          jobs,
          logger,
        })
      : null,
  );

  return {
    config,
    db,
    pool,
    clock,
    logger,
    jobs,
    email,
    github,
    google:
      overrides.google ??
      (config.GOOGLE_MODE === 'real'
        ? new HttpGoogleClient(config, { clock })
        : new FakeGoogleClient(config)),
    sandboxes: overrides.sandboxes ?? createSandboxProvider(config),
    store: overrides.store ?? createStore(config, clock),
    anthropic: overrides.anthropic ?? new HttpAnthropicClient(config),
    openai: overrides.openai ?? new HttpOpenAIClient(config),
    push:
      overrides.push ??
      new WebPushSender({
        publicKey: config.VAPID_PUBLIC_KEY,
        privateKey: config.VAPID_PRIVATE_KEY,
        subject: config.VAPID_SUBJECT,
      }),
    slack: overrides.slack ?? new FetchSlackSender(),
    crypto,
    listener,
    signInRelay: overrides.signInRelay ?? createSignInRelay(listener, db),
    relay: overrides.relay ?? new RelayHub(logger),
    bootedAt: overrides.bootedAt ?? clock.now(),
  };
}

export async function closeDeps(deps: Deps): Promise<void> {
  await deps.listener.close();
  await deps.pool.end();
}
