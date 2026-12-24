/**
 * The one rule for "this slice may get a sandbox now", shared by `scheduleSlices` and the run
 * view's waiting label: pending, no live sandbox, and its parent `passed` (or none).
 */
export function readySlices<
  S extends { id: string; seq: number; state: string; parentSliceId: string | null },
>(rows: S[], haveLive: ReadonlySet<string | null>): S[] {
  return rows
    .filter((s) => {
      if (s.state !== 'pending' || haveLive.has(s.id)) return false;
      const parent = s.parentSliceId
        ? rows.find((p) => p.id === s.parentSliceId)
        : undefined;
      return !parent || parent.state === 'passed';
    })
    .sort((a, b) => a.seq - b.seq);
}

/** Whether the per-run cap (`SLICE_SANDBOXES_PER_RUN`, 0 = none) still has room for one more. */
export const underSliceCap = (cap: number, count: number): boolean =>
  cap === 0 || count < cap;
