import { useEffect, useMemo, useState } from 'react';
import type { ComputeUsage } from '../../data/types';

/**
 * The run's compute in minutes from the API's `compute` (`usedMs` is worked out when the
 * server answered). While compute counts it ticks every second from the moment the value
 * arrived; otherwise it stays fixed.
 */
export function useComputeNow(compute: {
  usedMs: number;
  counting: boolean;
}): ComputeUsage {
  const { usedMs, counting } = compute;
  const [since, setSince] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const start = Date.now();
    setSince(start);
    setNow(start);
    if (!counting) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [usedMs, counting]);

  const countingMs = counting ? Math.max(0, now - since) : 0;
  const usedMin = Math.floor((usedMs + countingMs) / 60_000);
  return useMemo(() => ({ usedMin, counting }), [usedMin, counting]);
}
