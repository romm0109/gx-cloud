import { runs, sandboxes, slices, usageDays } from '@graph-execution-cloud/db';
import type { Db } from '@graph-execution-cloud/db';
import { fromApiId, toApiId } from '@graph-execution-cloud/shared';
import { and, asc, eq, gte, sql } from 'drizzle-orm';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export interface CostReportOptions {
  days?: number;
  now: Date;
  sandboxHourUsd: number;
}

export interface CostDayRow {
  day: string;
  runs: number;
  countedH: number;
  sandboxH: number;
  /** null when no time was counted. */
  ratio: number | null;
  costUsd: number;
}

export interface CostReport {
  rows: CostDayRow[];
  total: CostDayRow;
  text: string;
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const startOfDay = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;

/** Splits `[from, to)` at 00:00 UTC: the ms of the interval on each UTC day. */
function splitByDay(from: number, to: number): Map<string, number> {
  const out = new Map<string, number>();
  for (let t = from; t < to; ) {
    const next = Math.min(startOfDay(t) + DAY_MS, to);
    out.set(dayOf(t), (out.get(dayOf(t)) ?? 0) + (next - t));
    t = next;
  }
  return out;
}

const f2 = (n: number) => n.toFixed(2);

function rowOf(
  day: string,
  runCount: number,
  countedMs: number,
  sandboxMs: number,
  rate: number,
): CostDayRow {
  const countedH = countedMs / HOUR_MS;
  const sandboxH = sandboxMs / HOUR_MS;
  return {
    day,
    runs: runCount,
    countedH,
    sandboxH,
    ratio: countedMs > 0 ? sandboxH / countedH : null,
    costUsd: sandboxH * rate,
  };
}

function formatRow(r: CostDayRow): string {
  return [
    r.day.padEnd(10),
    String(r.runs).padStart(4),
    f2(r.countedH).padStart(9),
    f2(r.sandboxH).padStart(9),
    (r.ratio === null ? '-' : f2(r.ratio)).padStart(5),
    f2(r.costUsd).padStart(8),
  ].join('  ');
}

const HEADER = 'day         runs  counted_h  sandbox_h  ratio  cost_usd';

/**
 * Per UTC day for the last `days` days (today included): the runs with counted time or a sandbox,
 * the counted hours, the sandbox hours and their cost, then a total.
 *
 * `counted_h` sums refunded and non-refunded `usage_days.ms` alike: the report measures what the
 * work cost us, and a refund only gives the user their hours back.
 */
export async function costReport(
  db: Db,
  { days = 30, now, sandboxHourUsd }: CostReportOptions,
): Promise<CostReport> {
  const nowMs = now.getTime();
  const firstMs = startOfDay(nowMs) - (days - 1) * DAY_MS;
  const first = dayOf(firstMs);

  const counted = await db
    .select({
      id: usageDays.id,
      day: usageDays.day,
      runId: usageDays.runId,
      ms: usageDays.ms,
    })
    .from(usageDays)
    .where(gte(usageDays.day, first));
  const boxes = await db
    .select({
      runId: sandboxes.runId,
      createdAt: sandboxes.createdAt,
      destroyedAt: sandboxes.destroyedAt,
    })
    .from(sandboxes);

  const perDay = new Map<string, { runs: Set<string>; countedMs: number; sandboxMs: number }>();
  const bucket = (day: string) => {
    let b = perDay.get(day);
    if (!b) perDay.set(day, (b = { runs: new Set(), countedMs: 0, sandboxMs: 0 }));
    return b;
  };
  for (const u of counted) {
    if (u.ms <= 0) continue;
    const b = bucket(u.day);
    // A deleted run's row has no run_id; each row is one run on its day.
    b.runs.add(u.runId ?? `deleted:${u.id}`);
    b.countedMs += u.ms;
  }
  for (const s of boxes) {
    const end = Math.min(s.destroyedAt?.getTime() ?? nowMs, nowMs);
    for (const [day, ms] of splitByDay(Math.max(s.createdAt.getTime(), firstMs), end)) {
      const b = bucket(day);
      b.runs.add(s.runId);
      b.sandboxMs += ms;
    }
  }

  const rows: CostDayRow[] = [];
  const all = new Set<string>();
  let countedMs = 0;
  let sandboxMs = 0;
  for (let i = 0; i < days; i++) {
    const day = dayOf(firstMs + i * DAY_MS);
    const b = perDay.get(day);
    rows.push(rowOf(day, b?.runs.size ?? 0, b?.countedMs ?? 0, b?.sandboxMs ?? 0, sandboxHourUsd));
    for (const r of b?.runs ?? []) all.add(r);
    countedMs += b?.countedMs ?? 0;
    sandboxMs += b?.sandboxMs ?? 0;
  }
  const total = rowOf('total', all.size, countedMs, sandboxMs, sandboxHourUsd);
  return {
    rows,
    total,
    text: [HEADER, ...rows.map(formatRow), formatRow(total)].join('\n'),
  };
}

export interface RunCostReport {
  text: string;
  countedH: number;
  sandboxH: number;
}

/** One line per sandbox of the run, then its counted and sandbox totals. `runApiId` is `run_…`. */
export async function costReportForRun(
  db: Db,
  runApiId: string,
  { now, sandboxHourUsd }: { now: Date; sandboxHourUsd: number },
): Promise<RunCostReport> {
  const runId = fromApiId('run', runApiId);
  const [run] = await db.select({ id: runs.id }).from(runs).where(eq(runs.id, runId));
  if (!run) throw new Error(`No run ${runApiId}.`);
  const boxes = await db
    .select({
      job: sandboxes.job,
      seq: slices.seq,
      createdAt: sandboxes.createdAt,
      destroyedAt: sandboxes.destroyedAt,
    })
    .from(sandboxes)
    .leftJoin(slices, eq(slices.id, sandboxes.sliceId))
    .where(eq(sandboxes.runId, runId))
    .orderBy(asc(sandboxes.createdAt), asc(sandboxes.id));
  const [counted] = await db
    .select({ ms: sql<string>`coalesce(sum(${usageDays.ms}), 0)` })
    .from(usageDays)
    .where(and(eq(usageDays.runId, runId)));

  let sandboxMs = 0;
  const lines = ['job     slice  created                   destroyed                 hours'];
  for (const s of boxes) {
    const end = s.destroyedAt?.getTime() ?? now.getTime();
    const ms = Math.max(0, end - s.createdAt.getTime());
    sandboxMs += ms;
    lines.push(
      [
        s.job.padEnd(7),
        String(s.seq ?? '-').padStart(5),
        s.createdAt.toISOString().padEnd(24),
        (s.destroyedAt ? s.destroyedAt.toISOString() : 'live').padEnd(24),
        f2(ms / HOUR_MS).padStart(5),
      ].join('  '),
    );
  }
  const countedH = Number(counted?.ms ?? 0) / HOUR_MS;
  const sandboxH = sandboxMs / HOUR_MS;
  lines.push(
    `${toApiId('run', runId)}: counted ${f2(countedH)} h, sandbox ${f2(sandboxH)} h, cost ${f2(sandboxH * sandboxHourUsd)} USD`,
  );
  return { text: lines.join('\n'), countedH, sandboxH };
}
