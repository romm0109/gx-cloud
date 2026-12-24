import { realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createAgents } from './agents/index.js';
import { AiGaveUpError } from './ai-unavailable.js';
import { parseScenario } from './agents/scenario.js';
import { RunnerApi, RunnerApiError } from './api.js';
import { secretValues, type RunnerContext } from './context.js';
import { saveCheckpoint } from './checkpoint.js';
import { aiWaitOf } from './engine/sandbox-ai-wait.js';
import { keepRunTokenFromChildren, parseEnv, sandboxTokens } from './env.js';
import { classify, ReportedError } from './errors.js';
import { log, setLogSecrets } from './log.js';
import { startMemoryLog } from './memory.js';
import { RUNNER_VERSION } from './version.js';
import { runRunner } from './phases/index.js';
import { createToolchain } from './toolchain/mise.js';
import { applyProxySettings } from './toolchain/proxy-env.js';
import { installAgentUsageSink } from './metrics.js';

/**
 * Reads the env, says hello, starts the heartbeat and the command loop, then runs the phases.
 * After a recovery (`config.restore`) the work folder comes back from the checkpoint and the
 * phases resume at the one it was saved in. In subscription mode the sign-in comes first, while
 * the checkpoint downloads in the background (`runRunner`).
 */
export async function main(): Promise<void> {
  const env = parseEnv();
  keepRunTokenFromChildren();
  setLogSecrets(sandboxTokens(env));
  const api = new RunnerApi({
    apiUrl: env.GX_API_URL,
    token: env.GX_RUN_TOKEN,
    generation: env.GX_GENERATION,
  });
  // The sandbox is being stopped: its lifetime ran out (`timeout --signal=TERM`, PRD R3), or the
  // server destroys it (a deleted pod, docker stop). Save what we can, then exit. A sandbox the
  // server already marked destroyed gets 410 for the upload, so its save stops at once.
  let current: RunnerContext | undefined;
  const onSigterm = sigtermHandler({
    ctx: () => current,
    exit: (code) => api.exit(code),
  });
  process.on('SIGTERM', () => void onSigterm());

  const config = await helloWithRetry(api);
  const secrets = secretValues(config);
  setLogSecrets([...sandboxTokens(env), ...secrets]);
  log.info('said hello', {
    runId: config.runId,
    generation: config.generation,
    repos: config.repos.length,
    runnerVersion: RUNNER_VERSION,
  });
  // `sandbox memory` lines: peak, limit and OOM kills, to tell an exit 137 that ran out of memory.
  startMemoryLog();

  await mkdir(env.GX_WORKDIR, { recursive: true });
  // The proxy settings every package tool needs, for the repos' commands and the agents (never
  // the runner's own requests: Node reads NODE_USE_ENV_PROXY only when a process starts).
  await applyProxySettings();
  const scenario = env.ENGINE === 'fake' ? parseScenario(config.prd) : null;
  const ctx: RunnerContext = {
    env,
    config,
    api,
    workdir: env.GX_WORKDIR,
    secrets,
    scenario,
    // Set just below: the real agents read the context's current secrets and config.
    agents: undefined as unknown as RunnerContext['agents'],
    toolchain: createToolchain(),
    state: {
      tasks: new Map(),
      notDone: [],
      setups: new Map(),
      escalationQuestions: new Map(),
    },
  };
  ctx.agents = createAgents(env, scenario, {
    workdir: ctx.workdir,
    config: () => ctx.config,
    secrets: () => ctx.secrets,
    aiWait: () => aiWaitOf(ctx),
  });
  current = ctx;
  // Each agent CLI call's token usage goes to the server (run metrics).
  installAgentUsageSink(ctx);

  // A newer sandbox took over: stop working at once (the API then exits the process).
  api.onStale = async () => {
    await ctx.engine?.hardStop();
  };
  api.startHeartbeat();

  try {
    // A recovery restores its checkpoint while it signs in (run-retry PRD §7.11); a timed-out restore throws "Restoring the saved work timed out".
    await runRunner(ctx);
    await api.flush();
    log.info('every phase is done');
    // A slice job, or the main job after planning (API key mode), ends with the process (R4).
    if (ctx.state.jobDone) api.exit(0);
  } catch (err) {
    if (err instanceof RunnerApiError && err.status === 410) return;
    log.error('the runner failed', { error: String(err) });
    // A phase that already sent its own `error` event (clone, setup) isn't reported twice. An
    // agent that gave up waiting for the AI provider sent `ai_unavailable`: the server ends the run.
    if (!(err instanceof ReportedError) && !(err instanceof AiGaveUpError)) {
      api.emit({ type: 'error', ...classify(err, 'runner') });
    }
    await api.flush().catch(() => {});
    api.exit(1);
  }
}

/** How long a SIGTERM waits for its checkpoint: well under `timeout`'s 60 s `--kill-after`. */
export const SIGTERM_SAVE_TIMEOUT_MS = 30_000;
/** The exit code of a process ended by SIGTERM (128 + 15). */
export const SIGTERM_EXIT_CODE = 143;

/**
 * The SIGTERM handler: the first signal saves a checkpoint (once the runner has a phase to
 * save) and flushes `checkpoint_saved`, waiting at most `timeoutMs`, then exits. A failed or
 * timed-out save exits anyway, and a second signal exits at once.
 */
export function sigtermHandler(opts: {
  ctx: () => RunnerContext | undefined;
  exit: (code: number) => void;
  save?: (ctx: RunnerContext) => Promise<unknown>;
  timeoutMs?: number;
}): () => Promise<void> {
  const save = opts.save ?? ((ctx) => saveCheckpoint(ctx, 'periodic'));
  const timeoutMs = opts.timeoutMs ?? SIGTERM_SAVE_TIMEOUT_MS;
  let received = false;
  return async () => {
    if (received) {
      log.warn('a second SIGTERM, exiting now');
      opts.exit(SIGTERM_EXIT_CODE);
      return;
    }
    received = true;
    const ctx = opts.ctx();
    log.warn('SIGTERM: the sandbox is stopping, saving a checkpoint before exiting', {
      phase: ctx?.state.phase ?? null,
    });
    if (ctx?.state.phase) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          (async () => {
            await save(ctx);
            await ctx.api.flush();
          })(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`the checkpoint took longer than ${timeoutMs} ms`)),
              timeoutMs,
            );
          }),
        ]);
        log.info('SIGTERM: checkpoint saved');
      } catch (err) {
        log.warn('SIGTERM: saving a checkpoint failed, exiting anyway', { error: String(err) });
      } finally {
        clearTimeout(timer);
      }
    }
    opts.exit(SIGTERM_EXIT_CODE);
  };
}

/** How long the runner keeps saying hello: a deploy may keep the server down for minutes. */
export const HELLO_RETRY_MS = 30 * 60_000;

/**
 * Says hello, retrying while the API can't be reached or answers 5xx, for up to 30 minutes
 * (`HELLO_RETRY_MS`), so a sandbox outlives a deploy. The wait doubles from 0.5 s up to 10 s.
 * Any other answer (a 4xx) is thrown at once.
 */
export async function helloWithRetry(
  api: Pick<RunnerApi, 'hello'>,
  retryMs = HELLO_RETRY_MS,
): ReturnType<RunnerApi['hello']> {
  let delay = 500;
  const deadline = Date.now() + retryMs;
  for (;;) {
    try {
      return await api.hello();
    } catch (err) {
      const retryable = !(err instanceof RunnerApiError) || err.status >= 500;
      if (!retryable || Date.now() > deadline) throw err;
      log.warn('hello failed, retrying', {
        delayMs: delay,
        error: String(err),
      });
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 10_000);
    }
  }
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
  main().catch((err) => {
    log.error('the runner could not start', { error: String(err) });
    process.exit(1);
  });
}
