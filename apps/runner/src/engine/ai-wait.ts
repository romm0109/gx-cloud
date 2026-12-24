import type { RunnerEvent } from '@graph-execution-cloud/contracts';
import { log } from '../log.js';

/** A reset further away than this ends the wait at once (`ai_unavailable`). */
export const AI_WAIT_MAX_RESET_MS = 6 * 60 * 60_000;
/** With no reset time, the wait gives up after this much backing off in all, for one outage. */
export const AI_WAIT_MAX_BLIND_MS = 60 * 60_000;
/** The first backoff with no reset time; it doubles each round … */
export const AI_WAIT_FIRST_BACKOFF_MS = 5_000;
/** … up to this. */
export const AI_WAIT_MAX_BACKOFF_MS = 5 * 60_000;
/** A known reset is waited for until it plus this. */
export const AI_WAIT_AFTER_RESET_MS = 60_000;
/**
 * A wait that starts this soon after the last one ended `resumed` continues that outage's backoff
 * and its hour: the probe answered but the agents failed again at once (a probe that can't tell,
 * an agent the provider still refuses), so the hour's limit still applies.
 */
export const AI_WAIT_RELAPSE_MS = 10 * 60_000;

export type AiProbeResult =
  | { ok: true }
  | { ok: false; status?: number; resetsAt?: Date };

export type AiWaitEvent = Extract<
  RunnerEvent,
  { type: 'ai_waiting' | 'ai_resumed' | 'ai_unavailable' }
>;

export interface AiWaitDeps {
  /** The server's clock. */
  now(): Date;
  /** Waits `ms` of `now()`'s time (returns early once the runner is stopping). */
  sleep(ms: number): Promise<void>;
  /** One tiny call to the provider, with the agents' endpoint and credentials. */
  probe(): Promise<AiProbeResult>;
  /** When the server says the run's usage limit resets (`ai_resets_at`), if it knows. */
  serverResetsAt(): Date | undefined;
  emit(event: AiWaitEvent): void;
  /** The runner is stopping (a cancel or a hard stop): the wait ends. */
  stopped(): boolean;
}

export type AiWaitOutcome = 'resumed' | 'gave_up';

interface Outage {
  started: number;
  /** Time spent backing off with no reset time, and the next round's backoff. */
  blind: number;
  backoff: number;
  /** The latest reset any failure of this outage named. */
  resetsAt?: Date;
  done: Promise<AiWaitOutcome>;
}

const latest = (...dates: (Date | undefined)[]): Date | undefined =>
  dates.reduce<Date | undefined>(
    (a, d) => (d && (!a || d.getTime() > a.getTime()) ? d : a),
    undefined,
  );

/**
 * Waits for the AI provider after an AI-unavailable failure (AI usage-limit PRD): until the reset
 * plus 1 minute when it is known and at most 6 h away, else backing off 5 s, 10 s, … (at most
 * 5 min a round, 1 h in all), probing after each round. A reset over 6 h away gives up at once.
 * One instance is shared by the whole sandbox: a wait that starts while another runs joins its
 * outage (one `ai_waiting`, one outcome).
 */
export class AiWait {
  private outage: Outage | null = null;
  /** The last outage that ended `resumed`, and when (a relapse continues it). */
  private last: { outage: Outage; resumedAt: number } | null = null;

  constructor(private readonly deps: AiWaitDeps) {}

  /** The wait's clock (the server's). */
  now(): Date {
    return this.deps.now();
  }

  /** Whether an outage is being waited out now. */
  waiting(): boolean {
    return this.outage !== null;
  }

  /**
   * One probe, no wait and no events: whether the AI provider answers now. A task failure with no
   * AI-unavailable cause asks it (`RestartingEngine`): the engine's failure summary is an AI call
   * too, so a usage limit often leaves the failure unexplained. A probe that throws is unavailable.
   */
  async check(): Promise<AiProbeResult> {
    try {
      return await this.deps.probe();
    } catch {
      return { ok: false };
    }
  }

  wait(first: { status?: number; resetsAt?: Date; step?: string }): Promise<AiWaitOutcome> {
    if (this.outage) {
      this.outage.resetsAt = latest(this.outage.resetsAt, first.resetsAt);
      return this.outage.done;
    }
    const now = this.deps.now().getTime();
    const relapse =
      this.last && now - this.last.resumedAt <= AI_WAIT_RELAPSE_MS ? this.last.outage : null;
    if (relapse)
      log.warn('the AI provider failed again right after it answered, the outage goes on', {
        blindMs: relapse.blind,
      });
    const outage: Outage = {
      started: relapse?.started ?? now,
      blind: relapse?.blind ?? 0,
      backoff: relapse?.backoff ?? AI_WAIT_FIRST_BACKOFF_MS,
      ...(first.resetsAt ? { resetsAt: first.resetsAt } : {}),
      done: Promise.resolve('resumed'),
    };
    this.outage = outage;
    outage.done = this.run(outage, first)
      .then((outcome) => {
        this.last =
          outcome === 'resumed' ? { outage, resumedAt: this.deps.now().getTime() } : null;
        return outcome;
      })
      .finally(() => {
        if (this.outage === outage) this.outage = null;
      });
    return outage.done;
  }

  private async run(
    outage: Outage,
    first: { status?: number; step?: string },
  ): Promise<AiWaitOutcome> {
    const { deps } = this;
    deps.emit({
      type: 'ai_waiting',
      ...(first.status !== undefined ? { status: first.status } : {}),
      ...(first.step ? { step: first.step.slice(0, 100) } : {}),
    });
    const giveUp = (why: string): AiWaitOutcome => {
      const waitedMs = Math.max(0, deps.now().getTime() - outage.started);
      log.warn('the AI provider stays unavailable, giving up', { why, waitedMs });
      deps.emit({ type: 'ai_unavailable', waitedMs });
      return 'gave_up';
    };
    for (;;) {
      if (deps.stopped()) return 'gave_up';
      const now = deps.now().getTime();
      const reset = latest(outage.resetsAt, deps.serverResetsAt());
      const until = reset ? reset.getTime() - now : 0;
      if (until > AI_WAIT_MAX_RESET_MS) return giveUp('the reset is too far away');
      if (until > 0) {
        log.info('waiting for the AI provider’s reset', { resetsAt: reset!.toISOString() });
        await deps.sleep(until + AI_WAIT_AFTER_RESET_MS);
      } else {
        if (outage.blind >= AI_WAIT_MAX_BLIND_MS) return giveUp('no answer for an hour');
        const ms = Math.min(outage.backoff, AI_WAIT_MAX_BLIND_MS - outage.blind);
        log.info('waiting for the AI provider', { ms });
        await deps.sleep(ms);
        // Measured on the clock: a moved (dev/test) clock counts too.
        outage.blind += Math.max(ms, deps.now().getTime() - now);
        outage.backoff = Math.min(outage.backoff * 2, AI_WAIT_MAX_BACKOFF_MS);
      }
      if (deps.stopped()) return 'gave_up';
      let answer: AiProbeResult;
      try {
        answer = await deps.probe();
      } catch {
        answer = { ok: false };
      }
      if (answer.ok) {
        log.info('the AI provider answers again');
        deps.emit({ type: 'ai_resumed' });
        return 'resumed';
      }
      // Unavailable again: another round, with the new reset time when it gave one (a reset
      // that passed already is no longer waited for).
      outage.resetsAt = latest(outage.resetsAt, answer.resetsAt);
    }
  }
}

/**
 * The real clock and sleep: the server's clock (`Date.now()` plus the offset the long poll
 * measured), and a sleep in short real steps (at most 5 s) that ends once that clock passed the
 * deadline (so a moved dev/test clock ends it) or the runner is stopping.
 */
export function serverClock(opts: {
  offsetMs: () => number;
  stopped: () => boolean;
  stepMs?: number;
}): Pick<AiWaitDeps, 'now' | 'sleep'> {
  const now = () => new Date(Date.now() + opts.offsetMs());
  const step = opts.stepMs ?? 5_000;
  return {
    now,
    async sleep(ms) {
      const deadline = now().getTime() + ms;
      for (;;) {
        if (opts.stopped()) return;
        const left = deadline - now().getTime();
        if (left <= 0) return;
        await new Promise((r) => setTimeout(r, Math.min(step, left)));
      }
    },
  };
}
