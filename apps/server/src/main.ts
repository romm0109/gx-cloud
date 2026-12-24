import { migrate } from '@graph-execution-cloud/db';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { loadConfig, type Config } from './config.js';
import { closeDeps, createDeps, type Deps } from './deps.js';
import { startEgress } from './egress/start.js';
import { drainAll } from './lib/drain.js';
import { skipDowntime } from './modules/runs/downtime.js';
import { missingProductionCapabilities } from './providers/sandbox/types.js';
import { startWorker } from './worker/start.js';

export interface Started {
  deps: Deps;
  /** The API port, when role api runs. */
  apiPort?: number;
  stop(): Promise<void>;
}

/**
 * Migrates the database (unless `MIGRATE_ON_START` is false: on Fly the release command does),
 * builds the Deps and starts the roles for `config.ROLE`.
 */
export async function start(
  config: Config,
  overrides: Partial<Deps> = {},
): Promise<Started> {
  if (config.MIGRATE_ON_START) await migrate(config.DATABASE_URL);
  const deps = await createDeps(config, overrides);
  warnUnsafeSandboxes(deps);
  const stops: NamedStop[] = [];
  const role = config.ROLE;
  let apiPort: number | undefined;

  try {
    // Before a sandbox reports again and before the balance check runs.
    if (role !== 'egress') await skipDowntime(deps);
    if (role === 'api' || role === 'all') {
      const app = await buildApp(deps);
      await app.listen({ port: config.PORT, host: '0.0.0.0' });
      const address = app.server.address();
      apiPort =
        typeof address === 'object' && address ? address.port : config.PORT;
      stops.push({ role: 'api', stop: () => stopApi(app, deps.logger) });
    }
    if (role === 'worker' || role === 'all') {
      const worker = await startWorker(deps);
      stops.push({ role: 'worker', stop: () => worker.stop() });
    }
    if (role === 'egress' || role === 'all') {
      const egress = await startEgress(deps);
      stops.push({ role: 'egress', stop: () => egress.stop() });
    }
  } catch (err) {
    for (const { stop } of stops.reverse()) await stop().catch(() => {});
    await closeDeps(deps).catch(() => {});
    throw err;
  }

  deps.logger.info({ role, apiPort }, 'gx server started');

  let stopping: Promise<void> | null = null;
  return {
    deps,
    apiPort,
    stop() {
      stopping ??= (async () => {
        // Held responses end first, whatever the role order: the worker's stop waits for the jobs
        // already running, and an open SSE stream mustn't wait on them. A stream or long poll
        // opened afterwards ends at once (`onDrain`), and `stopApi` drains again.
        if (apiPort !== undefined)
          deps.logger.info({ drained: drainAll() }, 'ended open streams and long polls');
        await runStops([...stops].reverse(), deps.logger);
        await closeDeps(deps);
        deps.logger.info('gx server stopped');
      })();
      return stopping;
    },
  };
}

type StopLogger = Pick<Deps['logger'], 'info' | 'warn' | 'error'>;

/** A role's stop function, named for the shutdown log. */
export interface NamedStop {
  role: string;
  stop(): Promise<void>;
}

/**
 * Runs `stops` in order, logging `stopping <role>` and `<role> stopped` around each. One
 * failing is logged and doesn't stop the others.
 */
export async function runStops(
  stops: readonly NamedStop[],
  logger: StopLogger,
): Promise<void> {
  for (const { role, stop } of stops) {
    logger.info({ role }, `stopping ${role}`);
    try {
      await stop();
      logger.info({ role }, `${role} stopped`);
    } catch (err) {
      logger.error({ err, role }, 'error while stopping');
    }
  }
}

/** How long `stopApi` lets `app.close()` wait before cutting the remaining connections. */
export const API_CLOSE_BACKSTOP_MS = 5_000;

/**
 * Stops the API (PRD R6): ends every open SSE stream and command long poll (`drainAll`), then
 * `app.close()`. If close is still pending after `API_CLOSE_BACKSTOP_MS`, cuts every
 * connection left so it can finish.
 */
export async function stopApi(
  app: FastifyInstance,
  logger: StopLogger,
): Promise<void> {
  // `server.close()` closes the connections idle when it starts; a response that finishes later
  // (a drained stream, an answered long poll, any request in flight) would keep its keep-alive
  // connection open until `keepAliveTimeout`. Node reads it when each response finishes.
  // Newer Node adds `keepAliveTimeoutBuffer` (1 s) on top.
  Object.assign(app.server, { keepAliveTimeout: 1, keepAliveTimeoutBuffer: 0 });
  const drained = drainAll();
  logger.info({ drained }, 'ended open streams and long polls');
  const backstop = setTimeout(() => {
    logger.warn('api close still pending, closing every connection');
    app.server.closeAllConnections();
  }, API_CLOSE_BACKSTOP_MS);
  backstop.unref();
  try {
    await app.close();
  } finally {
    clearTimeout(backstop);
  }
}

/**
 * `ALLOW_UNSAFE_SANDBOXES=true` in production with a provider that can't enforce the sandbox
 * contract (R1): `loadConfig` let it start, and every start logs it as a structured warning.
 */
export function warnUnsafeSandboxes(deps: Pick<Deps, 'config' | 'sandboxes' | 'logger'>): void {
  if (deps.config.NODE_ENV !== 'production' || !deps.config.ALLOW_UNSAFE_SANDBOXES) return;
  const missing = missingProductionCapabilities(deps.sandboxes.capabilities);
  if (missing.length === 0) return;
  deps.logger.warn(
    { provider: deps.config.SANDBOX_PROVIDER, missing, capabilities: deps.sandboxes.capabilities },
    'ALLOW_UNSAFE_SANDBOXES=true: running with unsafe sandboxes',
  );
}

/** Under the pod's 60 s `terminationGracePeriodSeconds`: past it the process exits on its own with code 1. */
export const SHUTDOWN_DEADLINE_MS = 55_000;

/**
 * Stops `stop` on SIGTERM or SIGINT, then exits. If `stop` hasn't finished within
 * `deadlineMs`, logs it and exits with code 1.
 */
export function stopOnSignals(
  stop: () => Promise<void>,
  log: (msg: string) => void = console.log,
  deadlineMs: number = SHUTDOWN_DEADLINE_MS,
): void {
  let done = false;
  const handler = (signal: NodeJS.Signals) => {
    if (done) return;
    done = true;
    log(`${signal} received, shutting down`);
    setTimeout(() => {
      log(`shutdown still running after ${deadlineMs} ms, exiting`);
      process.exit(1);
    }, deadlineMs).unref();
    stop()
      .then(() => process.exit(0))
      .catch((err) => {
        console.error(err);
        process.exit(1);
      });
  };
  process.once('SIGTERM', handler);
  process.once('SIGINT', handler);
}

function isEntryPoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  start(loadConfig())
    .then((s) => stopOnSignals(s.stop, (m) => s.deps.logger.info(m)))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
