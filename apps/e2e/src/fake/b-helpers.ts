import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runEvents, sandboxes, sliceRepos, slices, tasks } from '@graph-execution-cloud/db';
import { expect } from '@playwright/test';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { runRow, runUuid } from '../db.js';
import { advanceClock, killSandbox, type SandboxTarget } from '../faults.js';
import type { Stack } from '../stack.js';

/**
 * Group B (sandboxes that die or hang). The watchdog finds a dead sandbox: it runs every minute of
 * real time, asks the provider about a sandbox only after a minute of quiet on the test clock, and
 * stands down for 3 minutes of test-clock time after the server booted. These helpers move the
 * test clock past those limits and run the watchdog at once (`POST /_gx/watchdog`) instead of
 * waiting for its minute.
 */

const SEC = 1000;
/** `BOOT_GRACE_SECONDS` (180) and a little more. */
const BOOT_GRACE_MS = 181 * SEC;
/** The watchdog asks the provider about a sandbox quiet for longer than a minute. */
const ASK_PROVIDER_AFTER_MS = 61 * SEC;

/** Runs the watchdog once now. */
export async function runWatchdog(stack: Stack): Promise<void> {
  const res = await fetch(`${stack.apiURL}/_gx/watchdog`, { method: 'POST' });
  if (!res.ok) throw new Error(`POST /_gx/watchdog: ${res.status} ${await res.text()}`);
}

/** Moves the test clock past the server's boot grace; call it before the run starts. */
export async function leaveBootGrace(stack: Stack): Promise<void> {
  await advanceClock(stack, BOOT_GRACE_MS);
}

type SandboxRow = typeof sandboxes.$inferSelect;

/** Slice `seq`'s id, or null while the run isn't planned yet. */
async function sliceId(stack: Stack, runId: string, seq: number): Promise<string | null> {
  const [row] = await stack.db
    .select({ id: slices.id })
    .from(slices)
    .where(and(eq(slices.runId, runUuid(runId)), eq(slices.seq, seq)));
  return row?.id ?? null;
}

/** Every sandbox of the job (and slice), oldest generation first. */
export async function sandboxesOf(stack: Stack, runId: string, target: SandboxTarget): Promise<SandboxRow[]> {
  const slice = target.sliceSeq !== undefined ? await sliceId(stack, runId, target.sliceSeq) : null;
  // Not planned yet: the slice has no sandbox.
  if (target.sliceSeq !== undefined && !slice) return [];
  return stack.db
    .select()
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, runUuid(runId)),
        eq(sandboxes.job, target.job),
        slice ? eq(sandboxes.sliceId, slice) : isNull(sandboxes.sliceId),
      ),
    )
    .orderBy(asc(sandboxes.generation));
}

/** The newest sandbox of the job (and slice), or null. */
export async function newestSandbox(stack: Stack, runId: string, target: SandboxTarget): Promise<SandboxRow | null> {
  return (await sandboxesOf(stack, runId, target)).at(-1) ?? null;
}

/** Waits until generation `generation` of the job is running and said hello. */
export async function untilLive(
  stack: Stack,
  runId: string,
  target: SandboxTarget,
  generation: number,
  opts: { timeout?: number } = {},
): Promise<SandboxRow> {
  let live: SandboxRow | null = null;
  await expect
    .poll(
      async () => {
        const row = await newestSandbox(stack, runId, target);
        live = row && row.status === 'running' && row.lastSeenAt !== null ? row : null;
        return live ? live.generation : (row?.generation ?? 0) - 0.5;
      },
      { message: `the ${target.job} sandbox's generation ${generation} is live`, timeout: opts.timeout ?? 60_000 },
    )
    .toBe(generation);
  return live!;
}

/**
 * The sandbox `victim` died: one minute of test-clock quiet, then the watchdog runs until `done`
 * holds (it found the dead sandbox and acted). A request the sandbox sent just before it died can
 * land after the clock moved and make it look fresh: then the clock moves on again, until it has
 * been quiet for a minute. The live sandboxes report every 10 s, so they stay well under the
 * 2 minutes that count as silent.
 */
export async function findDeath(
  stack: Stack,
  victim: string,
  done: () => Promise<boolean>,
  what: string,
): Promise<void> {
  await advanceClock(stack, ASK_PROVIDER_AFTER_MS);
  await expect
    .poll(
      async () => {
        const [row] = await stack.db.select().from(sandboxes).where(eq(sandboxes.id, victim));
        const quiet = row?.lastSeenAt ? stack.now() - row.lastSeenAt.getTime() : Infinity;
        if (quiet < ASK_PROVIDER_AFTER_MS) await advanceClock(stack, ASK_PROVIDER_AFTER_MS - quiet);
        await runWatchdog(stack);
        return done();
      },
      { message: what, timeout: 60_000 },
    )
    .toBe(true);
}

/** Whether the sandbox row is no longer live: the watchdog marked it lost (or it was destroyed). */
async function gone(stack: Stack, id: string): Promise<boolean> {
  const [row] = await stack.db.select().from(sandboxes).where(eq(sandboxes.id, id));
  return row?.status === 'lost' || row?.status === 'destroyed';
}

/** Kills the newest generation of the job (it must be live) and waits until the watchdog marked it lost. */
export async function killAndFind(stack: Stack, runId: string, target: SandboxTarget): Promise<SandboxRow> {
  const victim = await newestSandbox(stack, runId, target);
  if (!victim) throw new Error(`No ${target.job} sandbox to kill`);
  await killSandbox(stack, runId, target);
  await findDeath(
    stack,
    victim.id,
    () => gone(stack, victim.id),
    `the watchdog found the killed ${target.job} sandbox (generation ${victim.generation})`,
  );
  return victim;
}

/** Whether the sandbox's runner process (local provider, `meta.json`) is still alive. */
export function runnerAlive(stack: Stack, sandbox: SandboxRow): boolean {
  if (!sandbox.providerSandboxId) return false;
  try {
    const meta = JSON.parse(
      readFileSync(join(stack.dirs.sandboxes, sandbox.providerSandboxId, 'meta.json'), 'utf8'),
    ) as { pid?: number };
    if (!meta.pid) return false;
    process.kill(meta.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Generation `generation` of the job exits by itself (the scenario's `crashSandbox`): waits until
 * it said hello and its process is gone, then until the watchdog marked it lost.
 */
export async function crashAndFind(
  stack: Stack,
  runId: string,
  target: SandboxTarget,
  generation: number,
): Promise<SandboxRow> {
  let victim: SandboxRow | null = null;
  await expect
    .poll(
      async () => {
        const row = await newestSandbox(stack, runId, target);
        victim = row?.generation === generation && row.lastSeenAt !== null ? row : null;
        return victim !== null && !runnerAlive(stack, victim);
      },
      { message: `the ${target.job} sandbox's generation ${generation} crashed`, timeout: 90_000 },
    )
    .toBe(true);
  const id = victim!.id;
  await findDeath(
    stack,
    id,
    () => gone(stack, id),
    `the watchdog found the crashed ${target.job} sandbox (generation ${generation})`,
  );
  return victim!;
}

/** Whether every repo of slice `seq` that changed something has its bundle saved. */
export async function bundlesSaved(stack: Stack, runId: string, seq: number): Promise<boolean> {
  const id = await sliceId(stack, runId, seq);
  if (!id) return false;
  const rows = await stack.db.select().from(sliceRepos).where(eq(sliceRepos.sliceId, id));
  return rows.length > 0 && rows.every((r) => r.bundleKey !== null || r.publishState === null) &&
    rows.some((r) => r.bundleKey !== null);
}

/**
 * Moves the test clock `ms` forward a minute at a time; between steps it waits until every live
 * sandbox but `except` reported again, so only `except` (a hung one) goes quiet for that long.
 */
export async function advanceQuietly(stack: Stack, runId: string, ms: number, except: string): Promise<void> {
  for (let left = ms; left > 0; ) {
    const step = Math.min(left, 60 * SEC);
    const at = await advanceClock(stack, step);
    left -= step;
    await expect
      .poll(
        async () => {
          const live = await stack.db
            .select()
            .from(sandboxes)
            .where(and(eq(sandboxes.runId, runUuid(runId)), inArray(sandboxes.status, ['creating', 'running'])));
          return live
            .filter((s) => s.id !== except && s.lastSeenAt !== null)
            .every((s) => s.lastSeenAt!.getTime() >= at.getTime());
        },
        { message: 'the other live sandboxes reported after the clock moved', timeout: 30_000 },
      )
      .toBe(true);
  }
}

/** The run's status, polled. */
export async function untilRunStatus(
  stack: Stack,
  runId: string,
  status: string,
  opts: { timeout?: number } = {},
): Promise<void> {
  await expect
    .poll(async () => (await runRow(stack, runId)).status, {
      message: `run ${runId} is ${status}`,
      timeout: opts.timeout ?? 60_000,
    })
    .toBe(status);
}

export type TaskRow = typeof tasks.$inferSelect;

/** The run's tasks of slice `seq`, by seq. */
export async function sliceTasks(stack: Stack, runId: string, seq: number): Promise<TaskRow[]> {
  const id = await sliceId(stack, runId, seq);
  if (!id) return [];
  return stack.db
    .select()
    .from(tasks)
    .where(and(eq(tasks.runId, runUuid(runId)), eq(tasks.sliceId, id)))
    .orderBy(asc(tasks.seq));
}

/**
 * Waits until slice `seq` has `merged` tasks merged and saved in its checkpoint, and the rest of
 * its tasks are still building: the moment to stop its sandbox mid-build.
 */
export async function untilMergedAndSaved(
  stack: Stack,
  runId: string,
  seq: number,
  merged: number,
): Promise<TaskRow[]> {
  let rows: TaskRow[] = [];
  await expect
    .poll(
      async () => {
        rows = await sliceTasks(stack, runId, seq);
        const [slice] = await stack.db
          .select()
          .from(slices)
          .where(and(eq(slices.runId, runUuid(runId)), eq(slices.seq, seq)));
        const run = await runRow(stack, runId);
        const done = rows.filter((t) => t.state === 'merged');
        // A slice sandbox saves the slice's checkpoint; a main sandbox that builds, the run's.
        const saved = new Set([
          ...(slice?.checkpointMergedTaskIds ?? []),
          ...(run.checkpointMergedTaskIds ?? []),
        ]);
        return (
          done.length === merged &&
          done.every((t) => saved.has(t.engineTaskId)) &&
          rows.some((t) => t.state === 'running')
        );
      },
      { message: `slice ${seq} has ${merged} task(s) merged and saved, one building`, timeout: 90_000 },
    )
    .toBe(true);
  return rows;
}

/** The statuses the run moved through (`run.status` events), oldest first. */
export async function runStatuses(stack: Stack, runId: string): Promise<string[]> {
  const rows = await stack.db
    .select({ type: runEvents.type, data: runEvents.data })
    .from(runEvents)
    .where(eq(runEvents.runId, runUuid(runId)))
    .orderBy(asc(runEvents.id));
  return rows
    .filter((r) => r.type === 'run.status')
    .map((r) => String((r.data as { to?: unknown }).to ?? ''));
}

/** Finishes a fake Codex sign-in (`FAKE_SIGN_IN_DIR/<runId>.done`). */
export function finishCodexSignIn(stack: Stack, runId: string): void {
  // The runner names the file after the run's id; both spellings, so either form matches.
  for (const id of [runId, runUuid(runId)]) writeFileSync(join(stack.dirs.fakeSignIn, `${id}.done`), '');
}
