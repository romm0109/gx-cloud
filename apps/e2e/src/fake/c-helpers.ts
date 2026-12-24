import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS_FOLDER, sandboxes, signInCodes, sliceRepos, slices } from '@graph-execution-cloud/db';
import type { Page } from '@playwright/test';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { runRow, runUuid, taskRows } from '../db.js';
import { expect, type E2EUser } from '../gate.js';
import { RunPage, type StartRunOptions } from '../pages/index.js';
import { prd, type FakeScenarioInput } from '../scenario.js';
import { onboard } from '../setup.js';
import type { Stack } from '../stack.js';

/** Helpers for group C (deploys and server restarts, `c-deploy.e2e.ts`). */

export const MIN = 60_000;
/** The code the fake Claude sign-in accepts (`apps/runner/src/phases/sign-in/fake.ts`). */
export const FAKE_SIGN_IN_CODE = 'valid-code';

// ── starting a run ───────────────────────────────────────────

export interface StartedRun {
  runId: string;
  run: RunPage;
}

/**
 * Signs `user` up, connects fake GitHub (`acme/api`), starts a one-repo run scripted by `fake`
 * and opens its page. `claude: 'subscription'` signs in with the fake's code first.
 */
export async function startRun(
  page: Page,
  stack: Stack,
  user: E2EUser,
  title: string,
  fake: FakeScenarioInput,
  opts: { claude?: 'api_key' | 'subscription' } & Partial<StartRunOptions> = {},
): Promise<StartedRun> {
  const { claude = 'api_key', ...start } = opts;
  const runs = await onboard(page, stack, user, { repos: ['acme/api'], claude });
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd(title, fake),
    provider: 'claude',
    accessMode: claude,
    slicePrs: false,
    ...start,
  });
  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText(title);
  if (claude === 'subscription') await signIn(stack, run, runId);
  return { runId, run };
}

/** Pastes the fake's sign-in code on the run page; the run leaves `signing_in`. */
export async function signIn(stack: Stack, run: RunPage, runId: string): Promise<void> {
  await run.expectStatus('Waiting for sign-in', { timeout: 2 * MIN });
  expect(await run.signInLink()).toContain('fake=1');
  await run.submitSignInCode(FAKE_SIGN_IN_CODE);
  await expectRunStatus(stack, runId, ['setting_up', 'planning', 'waiting_for_you', 'running']);
}

// ── the run's row ────────────────────────────────────────────

type RunStatus = Awaited<ReturnType<typeof runRow>>['status'];

/** Waits until the run's status is one of `statuses`. */
export async function expectRunStatus(
  stack: Stack,
  runId: string,
  statuses: RunStatus[],
  timeout = 2 * MIN,
): Promise<void> {
  await expect
    .poll(async () => statuses.includes((await runRow(stack, runId)).status), {
      message: `run ${runId} reaches ${statuses.join(' or ')}`,
      timeout,
    })
    .toBe(true);
}

/** Waits until task `seq` of the run is being built (its agent is at work). */
export async function expectTaskBuilding(stack: Stack, runId: string, seq: number): Promise<void> {
  await expect
    .poll(async () => (await taskRows(stack, runId)).find((t) => t.seq === seq)?.state, {
      message: `task ${seq} of run ${runId} is running`,
      timeout: 3 * MIN,
    })
    .toBe('running');
}

/** Every task of the run is on its first attempt, and there is at least one. */
export async function expectNoAttemptUsed(stack: Stack, runId: string): Promise<void> {
  const tasks = await taskRows(stack, runId);
  expect(tasks.length).toBeGreaterThan(0);
  expect(tasks.map((t) => ({ seq: t.seq, attempt: t.attempt }))).toEqual(
    tasks.map((t) => ({ seq: t.seq, attempt: 1 })),
  );
}

/** The run's attempt per task seq. */
export async function attemptsOf(stack: Stack, runId: string): Promise<Record<number, number>> {
  return Object.fromEntries((await taskRows(stack, runId)).map((t) => [t.seq, t.attempt]));
}

/** The run's sign-in codes still stored (`sign_in_codes`). */
export async function signInCodeCount(stack: Stack, runId: string): Promise<number> {
  const rows = await stack.db
    .select({ id: signInCodes.id })
    .from(signInCodes)
    .where(eq(signInCodes.runId, runUuid(runId)));
  return rows.length;
}

/** The publish state of each of the run's slice repos. */
export async function publishStates(stack: Stack, runId: string): Promise<Array<string | null>> {
  const rows = await stack.db
    .select({ state: sliceRepos.publishState })
    .from(sliceRepos)
    .innerJoin(slices, eq(slices.id, sliceRepos.sliceId))
    .where(eq(slices.runId, runUuid(runId)));
  return rows.map((r) => r.state);
}

// ── sandboxes ────────────────────────────────────────────────

export interface SandboxSnapshot {
  id: string;
  job: string;
  sliceId: string | null;
  generation: number;
  restarts: number;
  status: string;
  providerSandboxId: string | null;
}

/** The run's sandboxes that are alive now (creating, running or paused). */
export async function snapshotSandboxes(stack: Stack, runId: string): Promise<SandboxSnapshot[]> {
  const rows = await stack.db
    .select()
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, runUuid(runId)),
        inArray(sandboxes.status, ['creating', 'running', 'paused']),
      ),
    )
    .orderBy(asc(sandboxes.createdAt));
  return rows.map((r) => ({
    id: r.id,
    job: r.job,
    sliceId: r.sliceId,
    generation: r.generation,
    restarts: r.restarts,
    status: r.status,
    providerSandboxId: r.providerSandboxId,
  }));
}

/**
 * None of the sandboxes alive in `before` was replaced: no sandbox of the run was lost or destroyed
 * as `replaced` / `relay_restart`, no later generation of the same job exists, and their restart
 * counts didn't move. (A sandbox that finished its job and was destroyed normally is fine.)
 */
export async function expectNoSandboxReplaced(
  stack: Stack,
  runId: string,
  before: SandboxSnapshot[],
): Promise<void> {
  expect(before.length, 'sandboxes alive before the restart').toBeGreaterThan(0);
  const rows = await stack.db.select().from(sandboxes).where(eq(sandboxes.runId, runUuid(runId)));
  const bad = rows.filter(
    (r) =>
      r.status === 'lost' ||
      r.destroyReason === 'replaced' ||
      r.destroyReason === 'relay_restart',
  );
  expect(bad.map((r) => `${r.job} g${r.generation}: ${r.status} ${r.destroyReason}`)).toEqual([]);
  for (const b of before) {
    const same = rows.filter((r) => r.job === b.job && r.sliceId === b.sliceId);
    expect(Math.max(...same.map((r) => r.generation)), `${b.job} sandbox generation`).toBe(b.generation);
    expect(rows.find((r) => r.id === b.id)?.restarts, `${b.job} sandbox restarts`).toBe(b.restarts);
  }
}

/** The run's newest live sandbox of `job`. */
export async function liveSandbox(
  stack: Stack,
  runId: string,
  job: 'main' | 'slice',
): Promise<SandboxSnapshot> {
  let found: SandboxSnapshot | undefined;
  await expect
    .poll(async () => {
      found = (await snapshotSandboxes(stack, runId)).filter((s) => s.job === job && s.providerSandboxId).at(-1);
      return Boolean(found);
    }, { message: `a live ${job} sandbox of run ${runId}` })
    .toBe(true);
  return found!;
}

/** The pid of a local sandbox's runner (its `meta.json`). */
function runnerPid(stack: Stack, providerSandboxId: string): number {
  const meta = JSON.parse(
    readFileSync(join(stack.dirs.sandboxes, providerSandboxId, 'meta.json'), 'utf8'),
  ) as { pid: number };
  return meta.pid;
}

/** Signals a local sandbox's runner group (it's started detached), as the provider does. */
function signalRunner(stack: Stack, providerSandboxId: string, signal: NodeJS.Signals): void {
  const pid = runnerPid(stack, providerSandboxId);
  try {
    process.kill(-pid, signal);
  } catch {
    process.kill(pid, signal);
  }
}

/** Freezes a runner (SIGSTOP), without telling the server. */
export const freezeRunner = (stack: Stack, providerSandboxId: string) =>
  signalRunner(stack, providerSandboxId, 'SIGSTOP');
/** Lets a frozen runner go on (SIGCONT). */
export const thawRunner = (stack: Stack, providerSandboxId: string) =>
  signalRunner(stack, providerSandboxId, 'SIGCONT');

/** Every `runner.log` of the run's sandboxes, joined. */
export async function runnerLogs(stack: Stack, runId: string): Promise<string> {
  const rows = await stack.db
    .select({ providerSandboxId: sandboxes.providerSandboxId })
    .from(sandboxes)
    .where(eq(sandboxes.runId, runUuid(runId)));
  return rows
    .map((r) => (r.providerSandboxId ? join(stack.dirs.sandboxes, r.providerSandboxId, 'runner.log') : ''))
    .filter((p) => p && existsSync(p))
    .map((p) => readFileSync(p, 'utf8'))
    .join('\n');
}

// ── the server's log ─────────────────────────────────────────

/** The watchdog checks a server's own downtime would trip (R4.2). */
const DOWNTIME_CHECKS = ['silent', 'exited', 'hello_timeout', 'relay_down', 'no_worker', 'slice_no_worker'];

/** The run's `ops_alert` lines in the server log, as their `check`s. */
export function opsAlerts(stack: Stack, runId: string): string[] {
  if (!existsSync(stack.dirs.serverLog)) return [];
  const id = runUuid(runId);
  const checks: string[] = [];
  for (const line of readFileSync(stack.dirs.serverLog, 'utf8').split('\n')) {
    if (!line.includes('"ops_alert"')) continue;
    try {
      const entry = JSON.parse(line) as { event?: string; runId?: string; check?: string };
      if (entry.event === 'ops_alert' && runUuid(entry.runId ?? '') === id && entry.check)
        checks.push(entry.check);
    } catch {
      /* not a JSON line */
    }
  }
  return checks;
}

/** The server wrote no alert for the run that its own downtime would explain. */
export function expectNoDowntimeAlert(stack: Stack, runId: string): void {
  expect(opsAlerts(stack, runId).filter((c) => DOWNTIME_CHECKS.includes(c))).toEqual([]);
}

// ── migrations (C8) ──────────────────────────────────────────

export interface ExtraMigration {
  dir: string;
  tag: string;
  /** The journal entry's `when`: drizzle records it as `created_at`. */
  when: number;
  cleanup(): void;
}

/** A copy of `packages/db/migrations` in a temporary folder, with one more no-op migration. */
export function migrationsWithNoop(): ExtraMigration {
  const dir = join(mkdtempSync(join(tmpdir(), 'gx-e2e-migrations-')), 'migrations');
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journalPath = join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
    entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
  };
  const last = journal.entries.at(-1)!;
  const idx = last.idx + 1;
  const tag = `${String(idx).padStart(4, '0')}_e2e_noop`;
  const when = Math.max(Date.now(), last.when + 1);
  writeFileSync(join(dir, `${tag}.sql`), 'select 1;\n');
  journal.entries.push({ idx, version: last.version, when, tag, breakpoints: true });
  writeFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  return { dir, tag, when, cleanup: () => rmSync(join(dir, '..'), { recursive: true, force: true }) };
}

/** Whether drizzle recorded the migration whose journal `when` this is as applied. */
export async function migrationApplied(stack: Stack, when: number): Promise<boolean> {
  const { rows } = await stack.db.execute<{ n: string }>(
    sql`select count(*) as n from drizzle.__drizzle_migrations where created_at = ${when}`,
  );
  return Number(rows[0]?.n ?? 0) === 1;
}

/** The `locked_by` of the run's queued `publish_slice` jobs (null: queued, not locked). */
export async function publishJobLocks(stack: Stack, runId: string): Promise<Array<string | null>> {
  const { rows } = await stack.db.execute<{ locked_by: string | null }>(
    sql`select j.locked_by from graphile_worker._private_jobs j
        join graphile_worker._private_tasks t on t.id = j.task_id
        where t.identifier = 'publish_slice' and (j.payload->>'runId')::uuid = ${runUuid(runId)}::uuid`,
  );
  return rows.map((r) => r.locked_by);
}
