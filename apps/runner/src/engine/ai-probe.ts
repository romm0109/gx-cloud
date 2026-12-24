import type { RunnerConfig } from '@graph-execution-cloud/contracts';
import { AI_UNAVAILABLE_STATUSES } from '../ai-unavailable.js';
import { log } from '../log.js';
import { callUpstream, readClaudeLogin, resetFromHeaders } from '../relay/tunnel.js';
import type { AiProbeResult } from './ai-wait.js';

/** Anthropic's API, when the run's config names no relay upstream. */
const ANTHROPIC_API = 'https://api.anthropic.com';
const PROBE_TIMEOUT_MS = 30_000;

export type AiProbeConfig = Pick<RunnerConfig, 'provider' | 'gateway'> &
  Partial<Pick<RunnerConfig, 'accessMode' | 'job' | 'relay' | 'lightModel'>>;

export interface AiProbeOptions {
  config: AiProbeConfig;
  /** The run token: the gateway's key (API key mode) or the relay's Bearer token. */
  runToken: string;
  /** Claude Code's credentials file, for a sandbox that calls Anthropic itself. */
  credentialsFile?: string;
  /** `HTTPS_PROXY`, for a direct call. */
  proxyUrl?: string;
  now?: () => Date;
  /**
   * The probe where no direct call can tell (a Codex subscription, a Claude subscription's main
   * sandbox with no readable login, no gateway URL): one tiny call through the agents' own CLI
   * (`cli-probe.ts`). Without it those answer ok, and the next real call is the probe.
   */
  cli?: () => Promise<AiProbeResult>;
}

type Headers = Record<string, string | string[] | undefined>;

/** What an answer's status means: 2xx and any status but 429/529/503/502 answer (the agents' own problem). */
function verdict(status: number, headers: Headers, now: Date): AiProbeResult {
  if (!AI_UNAVAILABLE_STATUSES.has(status)) return { ok: true };
  const resetsAt = resetFromHeaders(headers, now);
  return { ok: false, status, ...(resetsAt ? { resetsAt } : {}) };
}

const messageBody = (model: string) =>
  JSON.stringify({
    model,
    max_tokens: 1,
    messages: [{ role: 'user', content: 'Hi' }],
  });

/**
 * The probe `AiWait` calls before a retry: one tiny call with the endpoint and credentials the
 * agents use (AI usage-limit PRD).
 *
 * - Claude through the gateway: `POST <anthropicBaseUrl>/v1/messages`, `max_tokens: 1`, with the
 *   run token as the key, or as the Bearer token through the login relay (a slice or demo sandbox
 *   of a subscription run).
 * - Codex through the gateway: `POST <openaiBaseUrl>/responses`, the route the Codex CLI uses.
 * - A sandbox that calls Anthropic itself (a Claude subscription run's main sandbox): Anthropic's
 *   own URL with the saved login.
 * - Otherwise (no readable login, a Codex subscription, no gateway URL): `opts.cli`, the agents'
 *   own CLI with a one-word prompt, or ok without one.
 *
 * On a Claude subscription a direct call's "unavailable" is only a hint: the bare call isn't the
 * request Claude Code sends, and Anthropic can refuse it (429) while the agents' own calls on the
 * same login answer. Where `opts.cli` exists, it confirms: the CLI's answer decides.
 *
 * A network error is unavailable. Never logs headers or bodies.
 */
export function createAiProbe(opts: AiProbeOptions): () => Promise<AiProbeResult> {
  const now = opts.now ?? (() => new Date());
  const { config } = opts;
  const model = config.lightModel ?? 'claude-haiku-5-5';
  /** `round.askedCli` is set when this call's answer came from the CLI already (no direct call could tell). */
  const direct = async (round: { askedCli: boolean }): Promise<AiProbeResult> => {
    const fallback = (): Promise<AiProbeResult> => {
      round.askedCli = true;
      return opts.cli?.() ?? Promise.resolve({ ok: true });
    };
    const subscription = config.accessMode === 'subscription';
    try {
      if (config.provider === 'claude') {
        if (subscription && (config.job ?? 'main') === 'main')
          return (await directClaude(opts, model, now)) ?? (await fallback());
        const base = config.gateway.anthropicBaseUrl;
        if (!base) return await fallback();
        return await gatewayCall(
          `${base.replace(/\/+$/, '')}/v1/messages`,
          {
            'content-type': 'application/json',
            'anthropic-version': '2023-06-01',
            ...(subscription
              ? { authorization: `Bearer ${opts.runToken}` }
              : { 'x-api-key': opts.runToken }),
          },
          messageBody(model),
          now,
        );
      }
      const base = config.gateway.openaiBaseUrl;
      if (!base || subscription) return await fallback();
      return await gatewayCall(
        `${base.replace(/\/+$/, '')}/responses`,
        {
          'content-type': 'application/json',
          authorization: `Bearer ${opts.runToken}`,
        },
        JSON.stringify({ model: config.lightModel ?? 'gpt-5', input: 'Hi', max_output_tokens: 16 }),
        now,
      );
    } catch (err) {
      log.info('the AI probe could not reach the provider', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false };
    }
  };
  return async () => {
    const round = { askedCli: false };
    const answer = await direct(round);
    if (answer.ok || round.askedCli || !confirmsWithCli(config) || !opts.cli) return answer;
    const cli = await opts.cli();
    if (cli.ok) {
      log.warn('the direct AI probe was refused but the agents’ CLI answers, the AI provider is up', {
        status: answer.status,
      });
      return cli;
    }
    const resetsAt = cli.resetsAt ?? answer.resetsAt;
    return {
      ok: false,
      ...(answer.status !== undefined ? { status: answer.status } : {}),
      ...(resetsAt ? { resetsAt } : {}),
    };
  };
}

/** A Claude subscription's direct probe (the relay or the saved login): its refusal needs the CLI to confirm. */
const confirmsWithCli = (config: AiProbeConfig) =>
  config.provider === 'claude' && config.accessMode === 'subscription';

async function gatewayCall(
  url: string,
  headers: Record<string, string>,
  body: string,
  now: () => Date,
): Promise<AiProbeResult> {
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  await res.arrayBuffer().catch(() => undefined);
  log.info('AI probe answered', { status: res.status });
  return verdict(res.status, Object.fromEntries(res.headers), now());
}

async function directClaude(
  opts: AiProbeOptions,
  model: string,
  now: () => Date,
): Promise<AiProbeResult | null> {
  const login = opts.credentialsFile ? await readClaudeLogin(opts.credentialsFile) : null;
  // No readable login: the caller's fallback probes.
  if (!login) return null;
  const res = await callUpstream(
    {
      upstreamUrl: opts.config.relay?.upstreamUrl ?? ANTHROPIC_API,
      ...(opts.proxyUrl ? { proxyUrl: opts.proxyUrl } : {}),
    },
    {
      method: 'POST',
      path: '/v1/messages',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      bodyB64: Buffer.from(messageBody(model)).toString('base64'),
    },
    login,
  );
  res.resume();
  const status = res.statusCode ?? 0;
  log.info('AI probe answered', { status });
  return verdict(status, res.headers as Headers, now());
}
