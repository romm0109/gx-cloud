import type { RunnerConfig } from '@graph-execution-cloud/contracts';
import { AI_UNAVAILABLE_STATUSES } from '../ai-unavailable.js';
import { OursError } from '../errors.js';
import { log } from '../log.js';

export type FakeLlmConfig = Pick<RunnerConfig, 'provider' | 'gateway'>;

/**
 * A fake agent's model call found the AI provider unavailable: it answered 429, 529, 503 or 502,
 * or couldn't be reached. Its message is what a real agent CLI prints (`API Error: 429 {…}`), so
 * `classifyAiFailure` matches it; the fake engine makes it the task's failure, not an `OursError`.
 */
export class AiUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiUnavailableError';
  }
}

/** The provider's error body, short, for the failure's cause. */
async function errorText(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  return text.replace(/\s+/g, ' ').trim().slice(0, 400);
}

/** A network error of a model call, as an `AiUnavailableError` (`fetch failed`, with its code). */
function connectionError(err: unknown): AiUnavailableError {
  const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  const message = err instanceof Error ? err.message : String(err);
  return new AiUnavailableError(
    `API Error: Connection error (${message}${typeof code === 'string' ? `: ${code}` : ''})`,
  );
}

/**
 * The fake agents' stand-in for an LLM call, so a fake run's traffic goes through the gateway
 * like a real one's: a Codex run in API key mode calls `GET <openaiBaseUrl>/models` with the
 * run token (the gateway swaps in the user's OpenAI key). Other runs call nothing. Throws when
 * the gateway refuses, so a broken route fails the run: an `AiUnavailableError` for 429, 529,
 * 503, 502 or a network error.
 */
export async function callFakeLlm(
  config: FakeLlmConfig | undefined,
  runToken: string,
): Promise<void> {
  const base = config?.provider === 'codex' ? config.gateway?.openaiBaseUrl : null;
  if (!base) return;
  let res: Response;
  try {
    res = await fetch(`${base.replace(/\/+$/, '')}/models`, {
      headers: { authorization: `Bearer ${runToken}` },
    });
  } catch (err) {
    throw connectionError(err);
  }
  log.info('fake agent called the gateway', { route: 'openai', status: res.status });
  if (AI_UNAVAILABLE_STATUSES.has(res.status))
    throw new AiUnavailableError(`API Error: ${res.status} ${await errorText(res)}`);
  await res.body?.cancel();
  if (!res.ok)
    throw new Error(`The gateway's OpenAI route answered ${res.status}`);
}

/** How long a relayed call waits before it tries again after `503 relay_unavailable`. */
export const RELAY_RETRY_MS = 5_000;
/**
 * Tries after a `503` before the call fails: the relay is down until the watchdog replaces the
 * main sandbox and the user signs in again, and the slice sandbox is paused meanwhile, so the
 * call waits for it rather than failing the slice (about 10 minutes of the sandbox's own time).
 */
export const RELAY_RETRIES = 120;

export type FakeAnthropicConfig = Pick<RunnerConfig, 'provider' | 'accessMode' | 'job' | 'gateway'>;

/** Whether a fake agent of this sandbox calls Claude through the login relay (R6). */
export const callsThroughRelay = (config: FakeAnthropicConfig | undefined): boolean =>
  config?.provider === 'claude' &&
  config.accessMode === 'subscription' &&
  config.job !== 'main' &&
  Boolean(config.gateway?.anthropicBaseUrl);

/** Whether a fake agent of this sandbox calls Claude through the gateway with the run token as its key (API key mode). */
export const callsAnthropicWithKey = (config: FakeAnthropicConfig | undefined): boolean =>
  config?.provider === 'claude' &&
  config.accessMode === 'api_key' &&
  Boolean(config.gateway?.anthropicBaseUrl);

/**
 * A fake agent's stand-in for one Claude call: `POST <anthropicBaseUrl>/v1/messages` with the run
 * token, as the key in API key mode (`withKey`: the gateway swaps in the user's key), or as the Bearer token
 * in a slice or demo sandbox of a Claude subscription run (a placeholder: the main sandbox's relay
 * adds the login). The relay's `503 relay_unavailable` (no tunnel) is retried every 5 s, and one
 * that lasts throws an `OursError`; 429, 529, 502, any other 503, or a network error throws an
 * `AiUnavailableError`; any other non-2xx answer an `OursError`. Does nothing for other sandboxes.
 */
export async function callFakeAnthropic(
  config: FakeAnthropicConfig | undefined,
  runToken: string,
  opts: {
    retryMs?: number;
    retries?: number;
    step?: string;
    /** Calls in API key mode too (the fake engine's tasks); otherwise only through the relay. */
    withKey?: boolean;
  } = {},
): Promise<void> {
  const relayed = callsThroughRelay(config);
  if (!relayed && !(opts.withKey && callsAnthropicWithKey(config))) return;
  const base = config!.gateway.anthropicBaseUrl!.replace(/\/+$/, '');
  const retries = opts.retries ?? RELAY_RETRIES;
  const step = opts.step ?? 'agent';
  for (let attempt = 0; ; attempt++) {
    let status: number;
    let body = '';
    try {
      const res = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: {
          ...(relayed
            ? { authorization: `Bearer ${runToken}` }
            : { 'x-api-key': runToken }),
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'fake',
          max_tokens: 16,
          stream: true,
          messages: [{ role: 'user', content: 'Hello from a fake agent.' }],
        }),
      });
      status = res.status;
      // The answer streams through the relay: read all of it.
      if (status >= 200 && status < 300) await res.arrayBuffer().catch(() => undefined);
      else body = await errorText(res);
    } catch (err) {
      throw connectionError(err);
    }
    log.info('fake agent called the gateway', { route: 'anthropic', status });
    if (status >= 200 && status < 300) return;
    const noTunnel = relayed && status === 503 && body.includes('relay_unavailable');
    if (noTunnel && attempt < retries) {
      await new Promise((r) => setTimeout(r, opts.retryMs ?? RELAY_RETRY_MS));
      continue;
    }
    if (!noTunnel && AI_UNAVAILABLE_STATUSES.has(status))
      throw new AiUnavailableError(`API Error: ${status} ${body}`);
    throw new OursError(`The gateway's Anthropic route answered ${status}`, step);
  }
}
