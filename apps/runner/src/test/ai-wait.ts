import { AiWait, type AiProbeResult, type AiWaitEvent } from '../engine/ai-wait.js';

/**
 * An `AiWait` on a test clock for specs of its callers: each sleep moves the clock at once, the
 * probe answers from `answers` (then ok), and the events are collected.
 */
export function testAiWait(opts: { now?: number; answers?: AiProbeResult[] } = {}) {
  let t = opts.now ?? Date.parse('2026-12-02T10:00:00Z');
  const events: AiWaitEvent[] = [];
  const sleeps: number[] = [];
  const answers = [...(opts.answers ?? [])];
  const wait = new AiWait({
    now: () => new Date(t),
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    probe: async () => answers.shift() ?? { ok: true },
    serverResetsAt: () => undefined,
    emit: (e) => events.push(e),
    stopped: () => false,
  });
  return { wait, events, sleeps, now: () => t };
}
