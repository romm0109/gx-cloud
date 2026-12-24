import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from './log.js';

/**
 * The sandbox's memory, from its cgroup: what it uses now, the most it used, its limit and how
 * many processes the kernel killed for want of memory. The runner logs it (`sandbox memory`) so a
 * run that dies with exit 137 shows whether memory was the cause, and how close the others come.
 */

export interface SandboxMemory {
  currentMiB: number;
  /** The most the cgroup used since it started; null where the kernel doesn't say (v2 before 5.19). */
  peakMiB: number | null;
  /** null when the cgroup has no limit of its own. */
  limitMiB: number | null;
  /** Processes the kernel killed for want of memory (`oom_kill`); null where it doesn't say. */
  oomKills: number | null;
}

const MiB = 1024 * 1024;
/** A v1 cgroup without a limit says about 2^63. */
const NO_LIMIT = 2 ** 60;

async function readText(path: string): Promise<string | null> {
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch {
    return null;
  }
}

const bytes = (text: string | null): number | null => {
  if (text === null || text === 'max') return null;
  const n = Number(text);
  return Number.isFinite(n) && n < NO_LIMIT ? n : null;
};

const toMiB = (n: number | null) => (n === null ? null : Math.round(n / MiB));

function oomKillsOf(text: string | null): number | null {
  const m = text?.match(/^oom_kill (\d+)$/m);
  return m ? Number(m[1]) : null;
}

export interface ReadMemoryOptions {
  /** Where the cgroup filesystem is mounted. */
  cgroupRoot?: string;
}

/** Reads cgroup v2 (`memory.current`), else v1 (`memory/memory.usage_in_bytes`); null when neither is there. */
export async function readSandboxMemory(
  opts: ReadMemoryOptions = {},
): Promise<SandboxMemory | null> {
  const root = opts.cgroupRoot ?? '/sys/fs/cgroup';
  const v2 = bytes(await readText(join(root, 'memory.current')));
  let mem: SandboxMemory | null = null;
  if (v2 !== null) {
    mem = {
      currentMiB: toMiB(v2)!,
      peakMiB: toMiB(bytes(await readText(join(root, 'memory.peak')))),
      limitMiB: toMiB(bytes(await readText(join(root, 'memory.max')))),
      oomKills: oomKillsOf(await readText(join(root, 'memory.events'))),
    };
  } else {
    const v1 = join(root, 'memory');
    const usage = bytes(await readText(join(v1, 'memory.usage_in_bytes')));
    if (usage === null) return null;
    mem = {
      currentMiB: toMiB(usage)!,
      peakMiB: toMiB(bytes(await readText(join(v1, 'memory.max_usage_in_bytes')))),
      limitMiB: toMiB(bytes(await readText(join(v1, 'memory.limit_in_bytes')))),
      oomKills: oomKillsOf(await readText(join(v1, 'memory.oom_control'))),
    };
  }
  return mem;
}

/** Share of the limit above which a sample is a warning. */
export const HIGH_MEMORY_SHARE = 0.85;
export const SAMPLE_EVERY_MS = 30_000;
/** An ordinary sample is logged this often; a high one or a new OOM kill at once. */
export const REPORT_EVERY_MS = 5 * 60_000;

export interface MemoryLogOptions {
  read?: () => Promise<SandboxMemory | null>;
  sampleEveryMs?: number;
  reportEveryMs?: number;
  now?: () => number;
}

/**
 * Samples the sandbox's memory every 30 s and logs `sandbox memory` every 5 min, at once (warn)
 * when it goes above 85 % of the limit or the kernel killed a process for memory since the last
 * sample. Logs `peakMiB` as the kernel's peak, or the highest sample where the kernel has none.
 * Returns the stop function; the timer never keeps the process alive.
 */
export function startMemoryLog(opts: MemoryLogOptions = {}): () => void {
  const read = opts.read ?? (() => readSandboxMemory());
  const now = opts.now ?? Date.now;
  const reportEveryMs = opts.reportEveryMs ?? REPORT_EVERY_MS;
  let lastReport = -Infinity;
  let highestSample = 0;
  let oomKills: number | null = null;
  let high = false;

  const sample = async () => {
    const mem = await read().catch(() => null);
    if (!mem) return;
    const limit = mem.limitMiB;
    highestSample = Math.max(highestSample, mem.currentMiB);
    const peakMiB = Math.max(mem.peakMiB ?? 0, highestSample);
    const newKills =
      mem.oomKills !== null && oomKills !== null ? mem.oomKills - oomKills : 0;
    if (mem.oomKills !== null) oomKills = mem.oomKills;
    const nowHigh = limit !== null && mem.currentMiB >= limit * HIGH_MEMORY_SHARE;
    const data = {
      currentMiB: mem.currentMiB,
      peakMiB,
      limitMiB: limit,
      ...(limit !== null ? { usedPct: Math.round((mem.currentMiB / limit) * 100) } : {}),
      ...(mem.oomKills !== null ? { oomKills: mem.oomKills } : {}),
    };
    const t = now();
    if (newKills > 0) {
      log.warn('sandbox memory: the kernel killed a process for want of memory', {
        ...data,
        newOomKills: newKills,
      });
      lastReport = t;
    } else if (nowHigh && !high) {
      log.warn('sandbox memory is high', data);
      lastReport = t;
    } else if (t - lastReport >= reportEveryMs) {
      log.info('sandbox memory', data);
      lastReport = t;
    }
    high = nowHigh;
  };

  void sample();
  const timer = setInterval(() => void sample(), opts.sampleEveryMs ?? SAMPLE_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
