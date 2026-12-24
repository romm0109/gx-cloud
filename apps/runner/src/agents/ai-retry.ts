import { redact } from '@graph-execution-cloud/shared';
import { AiGaveUpError, classifyAiFailure } from '../ai-unavailable.js';
import type { AiWait } from '../engine/ai-wait.js';
import { log } from '../log.js';

export interface AiRetryOptions {
  /** The sandbox's shared wait; without one a failure is thrown as before. */
  aiWait?: AiWait | undefined;
  /** The step the call belongs to (`planner`, `setup`, …), for `ai_waiting` and the logs. */
  step?: string;
  /** Values hidden from the logged provider message. */
  secrets?: string[];
  /** Whether `err` may be an AI-unavailable failure at all (default: any error). */
  candidate?: (err: unknown) => boolean;
}

/**
 * Runs `call`, and while it fails because the AI provider is unavailable (`classifyAiFailure` on
 * its message), waits with the shared `AiWait` and runs the same call again. The wait giving up
 * throws an `AiGaveUpError`. Any other failure is thrown as it is.
 */
export async function retryWhileAiUnavailable<T>(
  call: () => Promise<T>,
  opts: AiRetryOptions,
): Promise<T> {
  const { aiWait } = opts;
  if (!aiWait) return call();
  const step = opts.step ?? 'agent';
  for (;;) {
    try {
      return await call();
    } catch (err) {
      if (opts.candidate && !opts.candidate(err)) throw err;
      const message = err instanceof Error ? err.message : String(err);
      const ai = classifyAiFailure(message, aiWait.now());
      if (!ai.unavailable) throw err;
      const shown = redact(message, opts.secrets ?? []).slice(0, 1000);
      log.warn('the AI provider is unavailable, waiting before trying again', {
        step,
        ...(ai.status !== undefined ? { status: ai.status } : {}),
        ...(ai.resetsAt ? { resetsAt: ai.resetsAt.toISOString() } : {}),
        error: shown,
      });
      const outcome = await aiWait.wait({
        ...(ai.status !== undefined ? { status: ai.status } : {}),
        ...(ai.resetsAt ? { resetsAt: ai.resetsAt } : {}),
        step,
      });
      if (outcome === 'gave_up')
        throw new AiGaveUpError(`Gave up waiting for the AI provider (${step}): ${shown}`, step);
    }
  }
}
