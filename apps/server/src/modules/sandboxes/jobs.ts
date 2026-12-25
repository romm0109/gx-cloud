import {
  type DestroyReason,
  ENDED_RUN_STATUSES,
  runs,
  sandboxes,
  withTx,
  type Tx,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import type { Config } from '../../config.js';
import type { Deps } from '../../deps.js';
import { toHostAlias } from '../../providers/sandbox/docker.js';
import type { SandboxSpec } from '../../providers/sandbox/index.js';
import { CA_ENV } from '../../providers/sandbox/runner-env.js';
import type { JobHandler } from '../../worker/jobs.js';
import { syncRunAiWait } from '../runs/ai-wait.js';
import { appendProgress } from '../runs/service.js';
import { DEMO_TIMEOUT_MS } from './demo-jobs.js';
import { queueGrant } from './admission.js';
import {
  hashToken,
  newAgentToken,
  newRunToken,
  type RunRow,
} from './service.js';
import { usesStoredLogin } from '../sign-in/stored-login.js';

/** Sandbox jobs: `create_sandbox`, `destroy_sandbox` (architecture 5.2, 5.8). */

export interface SandboxJobPayload {
  runId: string;
  generation: number;
  /** What the sandbox does (R4); `main` when absent. */
  job?: 'main' | 'slice' | 'demo';
  /** The slice a `slice` or `demo` sandbox works on. */
  sliceId?: string | null;
  /**
   * The new sandbox isn't a recovery: it keeps the restart count of the one before it instead of
   * adding one (a resumed run's sandboxes, a demo started again after GitHub came back).
   */
  keepRestarts?: boolean;
  /** The restart count the new row gets, whatever came before (a demo's attempt, from 0). */
  restarts?: number;
}

/** The row filter for a sandbox of `(runId, job, sliceId)`: `generation` is unique per that triple. */
function kindFilter(p: SandboxJobPayload) {
  return and(
    eq(sandboxes.runId, p.runId),
    eq(sandboxes.job, p.job ?? 'main'),
    p.sliceId ? eq(sandboxes.sliceId, p.sliceId) : isNull(sandboxes.sliceId),
  );
}

/** A sandbox lives at most 48 hours. */
export const SANDBOX_MAX_LIFETIME_SECONDS = 172_800;

const ENDED = new Set<string>(ENDED_RUN_STATUSES);
const trimSlash = (u: string) => u.replace(/\/+$/, '');

/**
 * The gateway's URLs as the sandbox sees them. `proxyUrl` carries no credentials: it's
 * `EGRESS_PROXY_PUBLIC_URL` (e.g. `https://<app>.fly.dev:8444`, TLS ended by Fly), else
 * `http://<EGRESS_PUBLIC_URL host>:<EGRESS_PROXY_PORT>`. With `SANDBOX_PROVIDER=docker`, a
 * `localhost` host becomes `DOCKER_HOST_ALIAS`: inside a container `localhost` is the container.
 * Both the sandbox's env and the runner's config (`/runner/v1/config`) read these, so the login
 * relay's tunnel, which the runner builds from the config's `gitBaseUrl`, reaches the host too.
 */
export function gatewayUrls(config: Config) {
  const asSandboxSees = (url: string) =>
    config.SANDBOX_PROVIDER === 'docker'
      ? toHostAlias(url, config.DOCKER_HOST_ALIAS)
      : url;
  const egress = asSandboxSees(trimSlash(config.EGRESS_PUBLIC_URL));
  const proxy = config.EGRESS_PROXY_PUBLIC_URL
    ? new URL(asSandboxSees(config.EGRESS_PROXY_PUBLIC_URL))
    : new URL(`http://${new URL(egress).hostname}:${config.EGRESS_PROXY_PORT}`);
  return {
    anthropicBaseUrl: `${egress}/anthropic`,
    openaiBaseUrl: `${egress}/openai`,
    gitBaseUrl: `${egress}/git`,
    proxyUrl: `${proxy.protocol}//${proxy.host}`,
    proxyHost: proxy.hostname,
  };
}

/** The proxy URL with the run token as its password. */
function proxyUrlWithToken(proxyUrl: string, token: string): string {
  const u = new URL(proxyUrl);
  return `${u.protocol}//gx:${token}@${u.host}`;
}

/**
 * The sandbox's spec. The env holds only the sandbox's two tokens and our URLs: never the user's
 * Anthropic or OpenAI key or GitHub token (in API key mode the gateway swaps the token for the key).
 *
 * - `GX_RUN_TOKEN` (`token`) is the runner's own: the runner API, the gateway's git route and the
 *   login relay's tunnel. The runner keeps it out of what it starts (`keepRunTokenFromChildren`).
 * - `GX_AGENT_TOKEN` (`kind.agentToken`) is what the agents and the repos' commands get: the
 *   provider's key variables and the proxy password. The gateway's model routes and its proxy
 *   take it; nothing else does. Without one (older callers), the run token stands in.
 */
export function sandboxSpec(
  config: Config,
  run: RunRow,
  generation: number,
  token: string,
  storeHosts: string[] = [],
  kind: {
    job?: 'main' | 'slice' | 'demo';
    sliceId?: string | null;
    agentToken?: string;
  } = {},
): SandboxSpec {
  const g = gatewayUrls(config);
  const apiUrl = trimSlash(config.SANDBOX_API_URL ?? config.PUBLIC_API_URL);
  const agentToken = kind.agentToken ?? token;
  const env: Record<string, string> = {
    GX_RUN_ID: toApiId('run', run.id),
    GX_GENERATION: String(generation),
    GX_RUN_TOKEN: token,
    ...(kind.agentToken ? { GX_AGENT_TOKEN: kind.agentToken } : {}),
    GX_API_URL: apiUrl,
    GX_GIT_URL: g.gitBaseUrl,
    HTTPS_PROXY: proxyUrlWithToken(g.proxyUrl, agentToken),
    ENGINE: config.ENGINE,
  };
  // The CONNECT proxy carries only HTTPS. Claude Code sends every request through HTTPS_PROXY, even
  // to an `http://` gateway, and gets `405 This port only
  // accepts CONNECT`. So a plain-HTTP gateway is reached directly: dev (localhost or Docker's host
  // alias) and OpenShift's service name (`gx-gateway.gx.svc`). Fly's gateway is HTTPS.
  // The same goes for a plain-HTTP API URL (OpenShift's `SANDBOX_API_URL`).
  const direct = [
    ...new Set(
      [new URL(g.gitBaseUrl), new URL(apiUrl)]
        .filter((u) => u.protocol === 'http:')
        .map((u) => u.hostname),
    ),
  ];
  if (direct.length > 0) {
    env.NO_PROXY = direct.join(',');
    env.no_proxy = direct.join(',');
  }
  // A tester finishes a fake Codex sign-in by creating `<FAKE_SIGN_IN_DIR>/<runId>.done`.
  if (config.ENGINE === 'fake' && config.FAKE_SIGN_IN_DIR)
    env.FAKE_SIGN_IN_DIR = config.FAKE_SIGN_IN_DIR;
  // In API key mode the provider's key variable is the agent token: the gateway swaps it.
  if (run.accessMode === 'api_key' && run.provider === 'claude') {
    env.ANTHROPIC_BASE_URL = g.anthropicBaseUrl;
    env.ANTHROPIC_API_KEY = agentToken;
  }
  // A Claude subscription run's slice and demo sandboxes reach Claude through the main sandbox's
  // login relay (R6): the agent token is only a placeholder; the login stays in the main sandbox.
  if (
    run.accessMode === 'subscription' &&
    run.provider === 'claude' &&
    kind.job &&
    kind.job !== 'main'
  ) {
    env.ANTHROPIC_BASE_URL = g.anthropicBaseUrl;
    env.ANTHROPIC_AUTH_TOKEN = agentToken;
  }
  // Local development: the server's stored Claude login (`CLAUDE_CODE_OAUTH_TOKEN`) goes to the
  // main sandbox only, which writes it where Claude Code keeps its login instead of signing in.
  // Slice and demo sandboxes still reach Claude through its login relay.
  if (usesStoredLogin(run, config) && (kind.job ?? 'main') === 'main')
    env.GX_CLAUDE_OAUTH_TOKEN = config.CLAUDE_CODE_OAUTH_TOKEN!;
  if (run.accessMode === 'api_key' && run.provider === 'codex') {
    env.OPENAI_BASE_URL = g.openaiBaseUrl;
    env.OPENAI_API_KEY = agentToken;
  }
  // The operator's own variables. They never replace ours, and the agents get them too.
  const extra = Object.entries({
    ...(config.SANDBOX_PROVIDER === 'openshift' &&
    config.OPENSHIFT_SANDBOX_CA_CONFIGMAP
      ? CA_ENV
      : {}),
    // Claude Code against a server that isn't Anthropic's: no calls to anything else, and no
    // request fields only Anthropic's API knows.
    ...(config.AI_MODEL
      ? {
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
          CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
        }
      : {}),
    ...config.SANDBOX_ENV,
  }).filter(([name]) => !(name in env));
  if (extra.length > 0) {
    Object.assign(env, Object.fromEntries(extra));
    env.GX_PASS_ENV = extra.map(([name]) => name).join(',');
  }
  // Our API, the gateway (HTTP side and CONNECT proxy), and the object store's presigned URLs.
  const allowOut = [
    ...new Set([
      new URL(apiUrl).hostname,
      new URL(config.EGRESS_PUBLIC_URL).hostname,
      g.proxyHost,
      ...storeHosts,
    ]),
  ];
  return {
    runId: run.id,
    generation,
    ...(kind.job && kind.job !== 'main'
      ? { job: kind.job, ...(kind.sliceId ? { slot: kind.sliceId } : {}) }
      : {}),
    env,
    allowOut,
    maxLifetimeSeconds: SANDBOX_MAX_LIFETIME_SECONDS,
    resources:
      kind.job === 'slice'
        ? {
            cpu: config.SLICE_SANDBOX_CPU,
            memoryMb: config.SLICE_SANDBOX_MEMORY_MB,
            diskGb: config.SANDBOX_DISK_GB,
          }
        : {
            cpu: config.SANDBOX_CPU,
            memoryMb: config.SANDBOX_MEMORY_MB,
            diskGb: config.SANDBOX_DISK_GB,
          },
  };
}

/**
 * Inserts the `creating` row of the sandbox `payload` describes, unless it exists. A replacement
 * inherits the restart count of the sandbox it replaces (per sandbox job), a demo gets its
 * deadline, and `created_at` is on `deps.clock`. Used when a sandbox request is granted
 * (`admission.ts`) and by `createSandbox`.
 */
export async function insertSandboxRow(
  tx: Tx,
  deps: Pick<Deps, 'clock' | 'config'>,
  payload: SandboxJobPayload,
): Promise<void> {
  const { runId, generation } = payload;
  const job = payload.job ?? 'main';
  const [prev] = await tx
    .select({ restarts: sandboxes.restarts })
    .from(sandboxes)
    .where(and(kindFilter(payload), eq(sandboxes.generation, generation - 1)))
    .limit(1);
  await tx
    .insert(sandboxes)
    .values({
      runId,
      generation,
      job,
      sliceId: payload.sliceId ?? null,
      restarts:
        payload.restarts ??
        (prev ? prev.restarts + (payload.keepRestarts ? 0 : 1) : 0),
      // A demo sandbox's whole job has 40 minutes (R13): past it, the watchdog fails the attempt.
      ...(job === 'demo'
        ? {
            stepDeadlineAt: new Date(
              deps.clock.now().getTime() + DEMO_TIMEOUT_MS,
            ),
          }
        : {}),
      status: 'creating',
      provider: deps.config.SANDBOX_PROVIDER,
      runTokenHash: hashToken(newRunToken()),
      // On `deps.clock`, which the watchdog's hello timeout measures against (not the database's).
      createdAt: deps.clock.now(),
    })
    .onConflictDoNothing();
}

/**
 * Creates the run's sandbox for `generation`, at most once: the row is inserted first, then the
 * platform is asked for a sandbox with the run's tags before a new one is created.
 */
export const createSandbox: JobHandler<SandboxJobPayload> = async (
  payload,
  deps,
) => {
  const { runId, generation } = payload;
  const job = payload.job ?? 'main';
  const sliceId = payload.sliceId ?? null;
  const [run] = await deps.db
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);
  if (!run) return;

  const row = await withTx(deps.db, async (tx) => {
    // Locked so a cancel either comes first (nothing is created) or sees this row (and destroys it).
    const [locked] = await tx
      .select({
        status: runs.status,
        cancelRequestedAt: runs.cancelRequestedAt,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .for('update');
    // A cancelled run starts no slice or demo sandbox (R9); only a main sandbox publishes its work.
    if (
      !locked ||
      ENDED.has(locked.status) ||
      (job !== 'main' && locked.cancelRequestedAt)
    ) {
      // A row granted before the end (`grant`) holds a slot of the cap: it's given back.
      const now = deps.clock.now();
      const [freed] = await tx
        .update(sandboxes)
        .set({
          status: 'destroyed',
          destroyedAt: now,
          destroyReason: 'run_ended',
          updatedAt: now,
        })
        .where(
          and(
            kindFilter(payload),
            eq(sandboxes.generation, generation),
            eq(sandboxes.status, 'creating'),
            isNull(sandboxes.providerSandboxId),
          ),
        )
        .returning({ id: sandboxes.id });
      if (freed) await queueGrant(tx, deps);
      return null;
    }
    await insertSandboxRow(tx, deps, payload);
    const [r] = await tx
      .select()
      .from(sandboxes)
      .where(and(kindFilter(payload), eq(sandboxes.generation, generation)))
      .for('update');
    return r!;
  });
  if (!row) return;
  if (row.providerSandboxId) return;
  if (row.status === 'lost' || row.status === 'destroyed') return;

  const found = await deps.sandboxes.findByTags(
    runId,
    generation,
    job,
    sliceId ?? undefined,
  );
  if (found && found.state !== 'missing') {
    await deps.db
      .update(sandboxes)
      .set({ providerSandboxId: found.providerId, updatedAt: sql`now()` })
      .where(eq(sandboxes.id, row.id));
    deps.logger.info(
      { runId, generation, providerId: found.providerId },
      'sandbox found by tags',
    );
    return;
  }

  if (!(await stillWanted(deps, runId, row.id))) {
    deps.logger.info(
      { runId, generation },
      'create_sandbox: the run ended, no sandbox created',
    );
    return;
  }

  // The tokens are only ever known here, so fresh ones replace the placeholder hash. They're
  // saved before `create`, so a sandbox created by a crashed attempt still has valid tokens.
  const token = newRunToken();
  const agentToken = newAgentToken();
  await deps.db
    .update(sandboxes)
    .set({
      runTokenHash: hashToken(token),
      agentTokenHash: hashToken(agentToken),
      updatedAt: sql`now()`,
    })
    .where(eq(sandboxes.id, row.id));
  await withTx(deps.db, (tx) =>
    appendProgress(
      tx,
      runId,
      generation > 1
        ? 'Starting a new workspace for the run'
        : 'Starting a private workspace for the run',
    ),
  );
  const startedMs = Date.now();
  deps.logger.info(
    { runId, sandboxId: row.id, generation, job, sliceId },
    'sandbox create requested',
  );
  const { providerId, logRef } = await deps.sandboxes.create(
    sandboxSpec(deps.config, run, generation, token, deps.store.hosts(), {
      job,
      sliceId,
      agentToken,
    }),
  );
  await deps.db
    .update(sandboxes)
    .set({
      providerSandboxId: providerId,
      logRef: logRef ?? null,
      updatedAt: sql`now()`,
    })
    .where(eq(sandboxes.id, row.id));
  await withTx(deps.db, (tx) =>
    appendProgress(tx, runId, 'Workspace started, waiting for it to connect'),
  );
  deps.logger.info(
    {
      runId,
      sandboxId: row.id,
      generation,
      job,
      sliceId,
      providerId,
      ms: Date.now() - startedMs,
    },
    'sandbox created',
  );
};

/** The run is still active and its sandbox row wasn't destroyed meanwhile. */
async function stillWanted(
  deps: Pick<Deps, 'db'>,
  runId: string,
  sandboxId: string,
): Promise<boolean> {
  const [run] = await deps.db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);
  const [row] = await deps.db
    .select({ status: sandboxes.status })
    .from(sandboxes)
    .where(eq(sandboxes.id, sandboxId))
    .limit(1);
  return Boolean(
    run &&
    !ENDED.has(run.status) &&
    row &&
    row.status !== 'destroyed' &&
    row.status !== 'lost',
  );
}

export interface DestroySandboxPayload extends SandboxJobPayload {
  /** The sandbox row to destroy, when the run has several (a slice sandbox); else the main one of `generation`. */
  sandboxId?: string;
  /** Set when the row may be gone before the job runs (a run or account deletion). */
  providerId?: string | null;
  /** Who asked for the destroy (`sandboxes.destroy_reason`). Absent in jobs queued before it existed. */
  reason?: DestroyReason;
}

/**
 * Destroys the sandbox of `(runId, generation)` and marks its row `destroyed`. When the row is
 * gone (the run or the account was deleted), it destroys `providerId` directly.
 */
export const destroySandbox: JobHandler<DestroySandboxPayload> = async (
  payload,
  deps,
) => {
  const { runId, generation, providerId, sandboxId, reason } = payload;
  const [row] = await deps.db
    .select()
    .from(sandboxes)
    .where(
      sandboxId
        ? eq(sandboxes.id, sandboxId)
        : and(kindFilter(payload), eq(sandboxes.generation, generation)),
    )
    .limit(1);
  if (!row) {
    if (providerId) {
      await destroyAtProvider(deps, providerId);
      deps.logger.info(
        {
          runId,
          generation,
          providerId,
          job: payload.job ?? 'main',
          reason: reason ?? null,
        },
        'sandbox destroyed (its row was already deleted)',
      );
    }
    return;
  }
  if (row.status === 'destroyed') return;
  const id = row.providerSandboxId ?? providerId ?? null;
  if (id) await destroyAtProvider(deps, id);
  const now = deps.clock.now();
  // `destroySandboxRow` may have set the reason already; the first one stays. Only the one that
  // marks the row `destroyed` logs it (the watchdog's lifetime part may destroy it meanwhile).
  const [marked] = await deps.db
    .update(sandboxes)
    .set({
      status: 'destroyed',
      destroyedAt: now,
      destroyReason: sql`coalesce(${sandboxes.destroyReason}, ${reason ?? null})`,
      updatedAt: now,
    })
    .where(and(eq(sandboxes.id, row.id), ne(sandboxes.status, 'destroyed')))
    .returning({ destroyReason: sandboxes.destroyReason });
  if (!marked) return;
  // Its slot of the cap is free: the next sandbox request may be granted.
  await queueGrant(deps.db, deps);
  // A destroyed sandbox doesn't keep the run waiting for the AI provider.
  if (row.waitingForAiSince)
    await withTx(deps.db, (tx) => syncRunAiWait(tx, row.runId, now));
  deps.logger.info(
    {
      runId,
      sandboxId: row.id,
      generation: row.generation,
      job: row.job,
      sliceId: row.sliceId,
      providerId: id,
      reason: marked.destroyReason ?? null,
    },
    'sandbox destroyed',
  );
};

export async function destroyAtProvider(
  deps: Pick<Deps, 'sandboxes'>,
  providerId: string,
): Promise<void> {
  try {
    await deps.sandboxes.destroy(providerId);
  } catch (err) {
    // Already gone counts as destroyed.
    if (
      (await deps.sandboxes.state(providerId).catch(() => null)) === 'missing'
    )
      return;
    throw err;
  }
}
