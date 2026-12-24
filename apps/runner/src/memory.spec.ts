import { log } from './log.js';
import { readSandboxMemory, startMemoryLog, type SandboxMemory } from './memory.js';
import { tempDir, writeFiles } from './test/helpers.js';

const MiB = 1024 * 1024;
let t: ReturnType<typeof tempDir>;

beforeEach(() => {
  t = tempDir();
});
afterEach(() => {
  t.cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('readSandboxMemory', () => {
  it('reads cgroup v2: current, peak, limit and OOM kills', async () => {
    writeFiles(t.dir, {
      'memory.current': `${1500 * MiB}\n`,
      'memory.peak': `${3900 * MiB}\n`,
      'memory.max': `${4096 * MiB}\n`,
      'memory.events': 'low 0\nhigh 0\nmax 12\noom 3\noom_kill 3\n',
    });
    expect(await readSandboxMemory({ cgroupRoot: t.dir })).toEqual({
      currentMiB: 1500,
      peakMiB: 3900,
      limitMiB: 4096,
      oomKills: 3,
    });
  });

  it('reads cgroup v1, and takes the task limit when the cgroup has none', async () => {
    writeFiles(t.dir, {
      'memory/memory.usage_in_bytes': `${800 * MiB}`,
      'memory/memory.max_usage_in_bytes': `${4000 * MiB}`,
      'memory/memory.limit_in_bytes': '9223372036854771712',
      'memory/memory.oom_control': 'oom_kill_disable 0\nunder_oom 0\noom_kill 1\n',
    });
    expect(
      await readSandboxMemory({ cgroupRoot: t.dir, taskLimitMiB: async () => 4096 }),
    ).toEqual({ currentMiB: 800, peakMiB: 4000, limitMiB: 4096, oomKills: 1 });
  });

  it('says null where the kernel says nothing: no peak, `max` limit, no events', async () => {
    writeFiles(t.dir, { 'memory.current': `${10 * MiB}`, 'memory.max': 'max' });
    expect(await readSandboxMemory({ cgroupRoot: t.dir })).toEqual({
      currentMiB: 10,
      peakMiB: null,
      limitMiB: null,
      oomKills: null,
    });
  });

  it('is null without a memory cgroup', async () => {
    expect(await readSandboxMemory({ cgroupRoot: t.dir })).toBeNull();
  });
});

describe('startMemoryLog', () => {
  const mem = (currentMiB: number, extra: Partial<SandboxMemory> = {}): SandboxMemory => ({
    currentMiB,
    peakMiB: null,
    limitMiB: 4096,
    oomKills: 0,
    ...extra,
  });

  function setup(samples: SandboxMemory[]) {
    vi.useFakeTimers();
    const info = vi.spyOn(log, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    let i = 0;
    const stop = startMemoryLog({
      read: async () => samples[Math.min(i++, samples.length - 1)]!,
      sampleEveryMs: 1000,
      reportEveryMs: 3000,
      now: () => Date.now(),
    });
    return { info, warn, stop };
  }

  it('logs the first sample, then one in every report period', async () => {
    const { info, warn, stop } = setup([mem(100), mem(200), mem(300), mem(400), mem(150)]);
    await vi.advanceTimersByTimeAsync(4000);
    stop();
    expect(warn).not.toHaveBeenCalled();
    expect(info.mock.calls.map((c) => c[1])).toEqual([
      { currentMiB: 100, peakMiB: 100, limitMiB: 4096, usedPct: 2, oomKills: 0 },
      // The kernel gave no peak: the highest sample so far.
      { currentMiB: 400, peakMiB: 400, limitMiB: 4096, usedPct: 10, oomKills: 0 },
    ]);
  });

  it('warns once when memory goes above 85 % of the limit, and again only after it came down', async () => {
    const { warn, stop } = setup([mem(100), mem(3600), mem(3700), mem(100), mem(3600)]);
    await vi.advanceTimersByTimeAsync(4000);
    stop();
    expect(warn.mock.calls.map((c) => [c[0], (c[1] as { currentMiB: number }).currentMiB])).toEqual([
      ['sandbox memory is high', 3600],
      ['sandbox memory is high', 3600],
    ]);
  });

  it('warns at once when the kernel killed a process for memory, with the kernel peak', async () => {
    const { warn, stop } = setup([mem(900), mem(1200, { peakMiB: 4090, oomKills: 2 })]);
    await vi.advanceTimersByTimeAsync(1000);
    stop();
    expect(warn).toHaveBeenCalledWith(
      'sandbox memory: the kernel killed a process for want of memory',
      { currentMiB: 1200, peakMiB: 4090, limitMiB: 4096, usedPct: 29, oomKills: 2, newOomKills: 2 },
    );
  });

  it('logs nothing where there is no cgroup', async () => {
    vi.useFakeTimers();
    const info = vi.spyOn(log, 'info').mockImplementation(() => {});
    const stop = startMemoryLog({ read: async () => null, sampleEveryMs: 1000 });
    await vi.advanceTimersByTimeAsync(3000);
    stop();
    expect(info).not.toHaveBeenCalled();
  });
});
