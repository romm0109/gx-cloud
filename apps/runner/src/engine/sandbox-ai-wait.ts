import type { RunnerContext } from '../context.js';
import { agentHome, claudeCredentialsFile } from '../relay/tunnel.js';
import { createAiProbe } from './ai-probe.js';
import { AiWait, serverClock } from './ai-wait.js';
import { createCliProbe } from './cli-probe.js';

/** Whether the runner is stopping (a cancel, a hard stop): an AI wait ends. */
const stopping = (ctx: RunnerContext) =>
  Boolean(ctx.state.stopped || ctx.state.stopReason);

/** An ISO time from the config or a long poll, or undefined when it is absent or unreadable. */
export function parseIsoTime(iso: string | null | undefined): Date | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : new Date(ms);
}

/**
 * The sandbox's one `AiWait`, made on first use: the server's clock (`serverOffsetMs`), the
 * server's reset time (the last long poll's `aiResetsAt`, before any the config's), the agents' probe
 * (through their CLI where no direct call can tell, with the real engine), and the runner's
 * events. Every engine run of the sandbox shares it.
 */
export function aiWaitOf(ctx: RunnerContext): AiWait {
  if (ctx.aiWait) return ctx.aiWait;
  const clock = serverClock({
    offsetMs: () => ctx.state.serverOffsetMs ?? 0,
    stopped: () => stopping(ctx),
  });
  ctx.aiWait = new AiWait({
    ...clock,
    probe: createAiProbe({
      config: ctx.config,
      runToken: ctx.env.GX_RUN_TOKEN,
      credentialsFile: claudeCredentialsFile(agentHome(ctx.env)),
      ...(ctx.env.HTTPS_PROXY ? { proxyUrl: ctx.env.HTTPS_PROXY } : {}),
      now: clock.now,
      // The fake engine has no CLI to ask: there the next real call is the probe.
      ...(ctx.env.ENGINE === 'real'
        ? {
            cli: createCliProbe({
              provider: ctx.config.provider,
              model: ctx.config.lightModel,
              home: agentHome(ctx.env),
              now: clock.now,
            }),
          }
        : {}),
    }),
    serverResetsAt: () =>
      'aiResetsAt' in ctx.state ? ctx.state.aiResetsAt : parseIsoTime(ctx.config.aiResetsAt),
    emit: (e) => ctx.api.emit(e),
    stopped: () => stopping(ctx),
  });
  return ctx.aiWait;
}
