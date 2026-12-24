import {
  AI_WAIT_MAX_BLIND_MS,
  AiWait,
  serverClock,
  type AiProbeResult,
  type AiWaitEvent,
} from './ai-wait.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-12-02T10:00:00Z');

/** An `AiWait` on a test clock: each sleep moves the clock; the probe answers from `answers` (then ok). */
function setUp(opts: { answers?: AiProbeResult[]; serverResetsAt?: Date } = {}) {
  let t = T0;
  const sleeps: number[] = [];
  const events: AiWaitEvent[] = [];
  const probes: number[] = [];
  const answers = [...(opts.answers ?? [])];
  let stopped = false;
  const wait = new AiWait({
    now: () => new Date(t),
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    probe: async () => {
      probes.push(t);
      return answers.shift() ?? { ok: true };
    },
    serverResetsAt: () => opts.serverResetsAt,
    emit: (e) => events.push(e),
    stopped: () => stopped,
  });
  return {
    wait,
    sleeps,
    events,
    probes,
    elapsed: () => t - T0,
    stop: () => {
      stopped = true;
    },
  };
}

const down = (n: number): AiProbeResult[] => Array.from({ length: n }, () => ({ ok: false, status: 503 }));

describe('AiWait', () => {
  it('a failure right after the probe answered continues the outage: the hour still ends it', async () => {
    // The probe always answers (it can't tell), but the agents fail again at once.
    const s = setUp();
    let outcome: string = 'resumed';
    let rounds = 0;
    while (outcome === 'resumed' && rounds < 100) {
      outcome = await s.wait.wait({ status: 503, step: 'task_agent' });
      rounds++;
    }
    expect(outcome).toBe('gave_up');
    expect(s.sleeps.slice(0, 4)).toEqual([5_000, 10_000, 20_000, 40_000]);
    expect(s.sleeps.reduce((a, b) => a + b, 0)).toBe(AI_WAIT_MAX_BLIND_MS);
    expect(s.events.at(-1)).toEqual({ type: 'ai_unavailable', waitedMs: HOUR });
  });

  it('a failure long after the provider answered again is a new outage', async () => {
    let t = T0;
    const sleeps: number[] = [];
    const wait = new AiWait({
      now: () => new Date(t),
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
      probe: async () => ({ ok: true }),
      serverResetsAt: () => undefined,
      emit: () => {},
      stopped: () => false,
    });
    expect(await wait.wait({ status: 503 })).toBe('resumed');
    t += 11 * MIN;
    expect(await wait.wait({ status: 503 })).toBe('resumed');
    expect(sleeps).toEqual([5_000, 5_000]);
  });

  it('backs off 5 s, 10 s, … capped at 5 min, and gives up after 1 h with ai_unavailable { waitedMs }', async () => {
    const s = setUp({ answers: down(100) });
    expect(await s.wait.wait({ status: 429, step: 'task_agent' })).toBe('gave_up');
    expect(s.sleeps.slice(0, 8)).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]);
    expect(Math.max(...s.sleeps)).toBe(300_000);
    expect(s.sleeps.reduce((a, b) => a + b, 0)).toBe(AI_WAIT_MAX_BLIND_MS);
    expect(s.events).toEqual([
      { type: 'ai_waiting', status: 429, step: 'task_agent' },
      { type: 'ai_unavailable', waitedMs: HOUR },
    ]);
  });

  it('a reset 2 h ahead sleeps until it plus 1 minute, then probes', async () => {
    const s = setUp();
    const resetsAt = new Date(T0 + 2 * HOUR);
    expect(await s.wait.wait({ status: 429, resetsAt })).toBe('resumed');
    expect(s.sleeps).toEqual([2 * HOUR + MIN]);
    expect(s.probes).toEqual([T0 + 2 * HOUR + MIN]);
    expect(s.events).toEqual([{ type: 'ai_waiting', status: 429 }, { type: 'ai_resumed' }]);
  });

  it('uses the server’s reset time when it is the latest', async () => {
    const s = setUp({ serverResetsAt: new Date(T0 + 3 * HOUR) });
    await s.wait.wait({ resetsAt: new Date(T0 + HOUR) });
    expect(s.sleeps).toEqual([3 * HOUR + MIN]);
  });

  it('a reset 7 h ahead gives up at once', async () => {
    const s = setUp();
    expect(await s.wait.wait({ status: 429, resetsAt: new Date(T0 + 7 * HOUR) })).toBe('gave_up');
    expect(s.sleeps).toEqual([]);
    expect(s.probes).toEqual([]);
    expect(s.events).toEqual([
      { type: 'ai_waiting', status: 429 },
      { type: 'ai_unavailable', waitedMs: 0 },
    ]);
  });

  it('a failing probe adds a round (with its new reset), an answering probe resumes', async () => {
    const s = setUp({
      answers: [{ ok: false, status: 429, resetsAt: new Date(T0 + 30 * MIN) }, { ok: false }],
    });
    expect(await s.wait.wait({ status: 503 })).toBe('resumed');
    // 5 s, then the probe's reset (+1 min), then the backoff goes on at 10 s.
    expect(s.sleeps).toEqual([5_000, 30 * MIN - 5_000 + MIN, 10_000]);
    expect(s.probes).toHaveLength(3);
    expect(s.events).toEqual([{ type: 'ai_waiting', status: 503 }, { type: 'ai_resumed' }]);
  });

  it('a probe that throws counts as unavailable', async () => {
    let calls = 0;
    const wait = new AiWait({
      now: () => new Date(T0),
      sleep: async () => {},
      probe: async () => {
        if (calls++ === 0) throw new Error('boom');
        return { ok: true };
      },
      serverResetsAt: () => undefined,
      emit: () => {},
      stopped: () => false,
    });
    expect(await wait.wait({})).toBe('resumed');
    expect(calls).toBe(2);
  });

  it('emits ai_waiting once per outage; a later outage emits it again', async () => {
    const s = setUp({ answers: down(3) });
    await s.wait.wait({ status: 529 });
    await s.wait.wait({ status: 429 });
    expect(s.events.map((e) => e.type)).toEqual([
      'ai_waiting',
      'ai_resumed',
      'ai_waiting',
      'ai_resumed',
    ]);
  });

  it('two concurrent waits share one outage, and the joined reset counts after a failing probe', async () => {
    const s = setUp({ answers: [{ ok: false }] });
    const a = s.wait.wait({ status: 429, resetsAt: new Date(T0 + HOUR) });
    const b = s.wait.wait({ status: 429, resetsAt: new Date(T0 + 2 * HOUR) });
    expect(s.wait.waiting()).toBe(true);
    expect(await Promise.all([a, b])).toEqual(['resumed', 'resumed']);
    expect(s.wait.waiting()).toBe(false);
    expect(s.probes).toHaveLength(2);
    expect(s.sleeps).toEqual([HOUR + MIN, HOUR]);
    expect(s.events.filter((e) => e.type === 'ai_waiting')).toHaveLength(1);
  });

  it('ends without ai_unavailable when the runner is stopping', async () => {
    const s = setUp({ answers: down(10) });
    const p = s.wait.wait({});
    s.stop();
    expect(await p).toBe('gave_up');
    expect(s.events.map((e) => e.type)).toEqual(['ai_waiting']);
  });
});

describe('serverClock', () => {
  beforeEach(() => vi.useFakeTimers({ now: T0 }));
  afterEach(() => vi.useRealTimers());

  it('is the server’s clock: our time plus the offset', () => {
    const clock = serverClock({ offsetMs: () => HOUR, stopped: () => false });
    expect(clock.now().getTime()).toBe(T0 + HOUR);
  });

  it('sleeps in steps of at most 5 s, and ends once a moved server clock passed the deadline', async () => {
    let offset = 0;
    const clock = serverClock({ offsetMs: () => offset, stopped: () => false });
    let done = false;
    void clock.sleep(HOUR).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(done).toBe(false);
    offset = HOUR;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(done).toBe(true);
  });

  it('ends at once when the runner is stopping', async () => {
    let stopped = false;
    const clock = serverClock({ offsetMs: () => 0, stopped: () => stopped });
    let done = false;
    void clock.sleep(HOUR).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(5_000);
    stopped = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(done).toBe(true);
  });
});
