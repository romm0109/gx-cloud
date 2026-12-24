import { execFile } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type {
  CheckpointPhase,
  PlannedSlice,
  PlannedTask,
  BaselineFailure,
  SetupSpec,
  TaskState,
  TestPlanResult,
} from '@graph-execution-cloud/contracts';
import type { EscalationInput, PlannedTestCase } from './agents/types.js';
import { RunnerApiError } from './api.js';
import type { PlanningState, RunnerContext } from './context.js';
import type { SliceRecord } from './engine/types.js';
import { OursError } from './errors.js';
import { git } from './git.js';
import { log } from './log.js';
import { commandEnv, runCommand } from './phases/setup.js';
import { repoDir } from './repos.js';
import { sandboxTokens } from './env.js';
import { progress } from './progress.js';
import { provisionRuntimes } from './toolchain/downloads.js';
import { prepareToolchain, toolchainEnvOf } from './toolchain/index.js';

/**
 * Checkpoints (R11): one `git bundle` per repo (every branch the run made, no dependencies or
 * build output) plus the runner's `state.json`, as one `tar.gz` in a temp file, streamed to the
 * run's checkpoint key (a slice sandbox's own, R5) with a presigned URL from `POST /runner/v1/uploads` kind `checkpoint`, then
 * reported with `checkpoint_saved` (`phase`, `savedAt`). After a recovery (PRD 7.13) the new
 * sandbox restores it and resumes at the saved phase.
 *
 * Saved after setup, after planning, after each merged task, every 5 minutes while tasks run,
 * and before a pause.
 */

const exec = promisify(execFile);

export type CheckpointReason = 'periodic' | 'pause' | 'final';

/** While tasks run, a periodic checkpoint is saved at least this often. */
export const CHECKPOINT_INTERVAL_MS = 5 * 60_000;

/** The runner's state in the work folder, saved with each checkpoint. */
export const STATE_FILE = 'state.json';

export interface SavedState {
  version: 1;
  phase: CheckpointPhase;
  tasks: (PlannedTask & { state: TaskState })[];
  notDone: string[];
  /** The planner's test cases (missing in checkpoints from before them). */
  testCases?: PlannedTestCase[];
  /** The planner's slices on a sliced run. */
  slices?: PlannedSlice[];
  /** Each slice's state, reason, branch heads and verdicts (by seq), on a sliced run. */
  sliceStates?: Record<string, SliceRecord>;
  /** The test plan's final verdicts and the repos a `must` failure left not done (after the engine finished). */
  testPlan?: TestPlanResult;
  notDoneRepos?: { runRepoId: string; reason: string }[];
  setups: {
    runRepoId: string;
    spec: SetupSpec;
    baselineFailures?: BaselineFailure[];
  }[];
  escalationQuestions: { questionId: string; input: EscalationInput }[];
  /** The question ids the runner waits on. */
  waitingOn: string[];
  /** Planning's progress while it waits on the user (a pause checkpoint in `planning`). */
  planning?: PlanningState;
}

/** Saves are one at a time, per context. */
const chains = new WeakMap<RunnerContext, Promise<unknown>>();

/** Checkpoints that failed one after the other, per context; the third throws. */
const failures = new WeakMap<RunnerContext, number>();
export const MAX_CONSECUTIVE_CHECKPOINT_FAILURES = 3;
/**
 * How long saves that failed because the server can't be reached go uncounted (as the hello
 * retry, `HELLO_RETRY_MS`): a deploy is over by then, so a server that still answers 502–504 or
 * can't be reached after this is a lasting failure, and counts.
 */
export const UNREACHABLE_GRACE_MS = 30 * 60_000;
/** When the current run of "server can't be reached" save failures began (real time), per context. */
const unreachableSince = new WeakMap<RunnerContext, number>();

/** Writes `state.json` and one bundle per repo, packs them, streams the archive to storage and emits `checkpoint_saved`. Returns the key. */
export async function saveCheckpoint(
  ctx: RunnerContext,
  reason: CheckpointReason,
): Promise<string> {
  const prev = chains.get(ctx) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => saveNow(ctx, reason));
  chains.set(ctx, next);
  return next;
}

export function currentState(ctx: RunnerContext): SavedState {
  return {
    version: 1,
    phase: ctx.state.phase ?? 'setting_up',
    tasks: [...ctx.state.tasks.values()].map((t) => ({
      ...t,
      dependsOn: [...t.dependsOn],
    })),
    notDone: [...ctx.state.notDone],
    ...(ctx.state.testCases
      ? {
          testCases: ctx.state.testCases.map((c) => ({
            ...c,
            steps: [...c.steps],
          })),
        }
      : {}),
    ...(ctx.state.slices
      ? { slices: ctx.state.slices.map((s) => ({ ...s, repos: [...s.repos] })) }
      : {}),
    ...(ctx.state.sliceStates
      ? { sliceStates: structuredClone(ctx.state.sliceStates) }
      : {}),
    ...(ctx.state.testPlan ? { testPlan: ctx.state.testPlan } : {}),
    ...(ctx.state.notDoneRepos
      ? { notDoneRepos: [...ctx.state.notDoneRepos] }
      : {}),
    setups: [...ctx.state.setups].map(([runRepoId, s]) => ({
      runRepoId,
      spec: s.spec,
      baselineFailures: s.baselineFailures,
    })),
    escalationQuestions: [...ctx.state.escalationQuestions].map(
      ([questionId, input]) => ({ questionId, input }),
    ),
    waitingOn: [
      ...ctx.state.escalationQuestions.keys(),
      ...(ctx.state.planning?.pending?.asks.map((a) => a.questionId) ?? []),
    ],
    ...(ctx.state.planning?.pending
      ? { planning: structuredClone(ctx.state.planning) }
      : {}),
  };
}

/** Where a repo's bundle sits inside the archive. */
export const bundlePath = (runRepoId: string) => `bundles/${runRepoId}.bundle`;

async function saveNow(
  ctx: RunnerContext,
  reason: CheckpointReason,
): Promise<string> {
  const state = currentState(ctx);
  const tmp = await mkdtemp(join(tmpdir(), 'gx-checkpoint-'));
  try {
    // The archive holds the bundles and `state.json` only: no dependencies, no build output.
    const stage = join(tmp, 'stage');
    await mkdir(join(stage, 'bundles'), { recursive: true });
    await writeFile(join(stage, STATE_FILE), JSON.stringify(state, null, 2));
    for (const repo of ctx.config.repos) {
      const dir = repoDir(ctx, repo.fullName);
      if (!existsSync(join(dir, '.git'))) continue;
      await git(
        ['bundle', 'create', '--quiet', join(stage, bundlePath(repo.runRepoId)), '--branches'],
        { cwd: dir, secrets: ctx.secrets },
      );
    }
    const file = join(tmp, 'checkpoint.tar.gz');
    await exec('tar', ['-czf', file, '-C', stage, '.'], {
      maxBuffer: 16 * 1024 * 1024,
    });
    const sizeBytes = (await stat(file)).size;
    // A stream: the archive is never read into memory.
    const { key } = await ctx.api.upload(
      { kind: 'checkpoint' },
      createReadStream(file),
      { size: sizeBytes },
    );
    ctx.api.emit({
      type: 'checkpoint_saved',
      key,
      reason,
      phase: state.phase,
      savedAt: new Date().toISOString(),
      sizeBytes,
      mergedEngineTaskIds: state.tasks
        .filter((t) => t.state === 'merged')
        .map((t) => t.engineTaskId),
    });
    failures.delete(ctx);
    unreachableSince.delete(ctx);
    log.info('checkpoint saved', { reason, phase: state.phase, bytes: sizeBytes });
    return key;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Network errors of a request that never reached a server (or whose connection it dropped). */
const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * Whether a save failed because the server couldn't be reached: `fetch` failed on a connection
 * error, or the server (or the proxy in front of it) answered 502, 503 or 504 while it restarts.
 */
export function serverUnreachable(err: unknown): boolean {
  if (err instanceof RunnerApiError) return [502, 503, 504].includes(err.status);
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    const code = (e as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && UNREACHABLE_CODES.has(code)) return true;
  }
  return false;
}

/**
 * A checkpoint at a trigger (after setup, planning, a merged task, a slice change, every 5
 * minutes). A failure is an `ours` error (the server writes `ops_alert` `checkpoint_failed`) and
 * the next trigger tries again; the third failure in a row throws an `OursError`, which makes
 * the watchdog replace the sandbox. A failure because the server can't be reached isn't counted
 * during its first 30 minutes (`UNREACHABLE_GRACE_MS`).
 */
export async function savePeriodicCheckpoint(
  ctx: RunnerContext,
): Promise<void> {
  try {
    await saveCheckpoint(ctx, 'periodic');
  } catch (err) {
    // The server is down (a deploy or a restart, R4.2): nothing is wrong with the sandbox, and
    // the next trigger after it is back saves the work. It isn't counted for
    // `UNREACHABLE_GRACE_MS`, so a deploy can't make the runner give up; past that it counts.
    if (serverUnreachable(err)) {
      const since = unreachableSince.get(ctx) ?? Date.now();
      unreachableSince.set(ctx, since);
      if (Date.now() - since < UNREACHABLE_GRACE_MS) {
        log.warn('saving a checkpoint failed: the server can’t be reached, the next trigger tries again', {
          error: String(err),
        });
        return;
      }
    } else {
      unreachableSince.delete(ctx);
    }
    const count = (failures.get(ctx) ?? 0) + 1;
    failures.set(ctx, count);
    log.warn('saving a checkpoint failed', { error: String(err), count });
    ctx.api.emit({
      type: 'error',
      kind: 'ours',
      step: 'checkpoint_failed',
      cause: `Saving a checkpoint failed (${count} in a row).`,
      detail: String(err).slice(0, 500),
    });
    if (count >= MAX_CONSECUTIVE_CHECKPOINT_FAILURES)
      throw new OursError(
        `Saving a checkpoint failed ${count} times in a row.`,
        'checkpoint',
        { cause: err },
      );
  }
}

/**
 * Restores the work folder from `archive` (a checkpoint) and the runner's state from its
 * `state.json`. Tasks the server holds as merged (`mergedEngineTaskIds`) are merged; any other
 * task that was in progress starts again. Returns the phase to resume at.
 */
export async function restoreCheckpoint(
  ctx: RunnerContext,
  archiveFile: string,
  mergedEngineTaskIds: string[],
  opts: { signal?: AbortSignal } = {},
): Promise<CheckpointPhase> {
  const stage = await mkdtemp(join(tmpdir(), 'gx-unpack-'));
  try {
    // The signal kills `tar` when the restore runs out of time (`fetchAndRestore`).
    await exec('tar', ['-xzf', archiveFile, '-C', stage], {
      maxBuffer: 16 * 1024 * 1024,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    return await restoreFrom(ctx, stage, mergedEngineTaskIds);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function restoreFrom(
  ctx: RunnerContext,
  stage: string,
  mergedEngineTaskIds: string[],
): Promise<CheckpointPhase> {
  let saved: SavedState | null = null;
  try {
    saved = JSON.parse(
      await readFile(join(stage, STATE_FILE), 'utf8'),
    ) as SavedState;
  } catch (err) {
    log.warn('the checkpoint has no readable state.json, starting from setup', {
      error: String(err),
    });
  }
  await restoreRepos(ctx, stage);
  const merged = new Set(mergedEngineTaskIds);
  ctx.state.tasks.clear();
  for (const t of saved?.tasks ?? []) {
    const state: TaskState = merged.has(t.engineTaskId)
      ? 'merged'
      : t.state === 'dropped'
        ? 'dropped'
        : 'not_started';
    ctx.state.tasks.set(t.engineTaskId, { ...t, state });
  }
  ctx.state.notDone = [];
  if (saved?.testCases) ctx.state.testCases = saved.testCases;
  else delete ctx.state.testCases;
  if (saved?.slices) ctx.state.slices = saved.slices;
  else delete ctx.state.slices;
  if (saved?.sliceStates) ctx.state.sliceStates = saved.sliceStates;
  else delete ctx.state.sliceStates;
  if (saved?.testPlan) ctx.state.testPlan = saved.testPlan;
  else delete ctx.state.testPlan;
  if (saved?.notDoneRepos) ctx.state.notDoneRepos = saved.notDoneRepos;
  else delete ctx.state.notDoneRepos;
  ctx.state.setups = new Map(
    (saved?.setups ?? []).map((s) => [
      s.runRepoId,
      { spec: s.spec, baselineFailures: s.baselineFailures ?? [] },
    ]),
  );
  ctx.state.escalationQuestions = new Map(
    (saved?.escalationQuestions ?? []).map((q) => [q.questionId, q.input]),
  );
  if (saved?.planning) ctx.state.planning = saved.planning;
  else delete ctx.state.planning;
  await installAfterRestore(ctx);
  const phase = saved?.phase ?? 'setting_up';
  ctx.state.phase = phase;
  ctx.restored = { phase };
  log.info('restored the checkpoint', {
    phase,
    tasks: ctx.state.tasks.size,
    merged: merged.size,
  });
  return phase;
}

/** Clones each repo through the gateway and applies its bundle: every branch the run made comes back. */
async function restoreRepos(ctx: RunnerContext, stage: string): Promise<void> {
  const base = ctx.env.GX_GIT_URL.replace(/\/+$/, '');
  for (const repo of ctx.config.repos) {
    const dir = repoDir(ctx, repo.fullName);
    const bundle = join(stage, bundlePath(repo.runRepoId));
    await rm(dir, { recursive: true, force: true });
    await mkdir(dirname(dir), { recursive: true });
    await git(
      ['clone', '--quiet', '--no-checkout', `${base}/${repo.fullName}.git`, dir],
      { network: true, token: ctx.env.GX_RUN_TOKEN, secrets: ctx.secrets },
    );
    if (!existsSync(bundle)) {
      await git(['checkout', '--quiet', '-B', repo.headBranch, repo.baseSha], {
        cwd: dir,
        secrets: ctx.secrets,
      });
      continue;
    }
    await git(
      ['fetch', '--quiet', '--update-head-ok', bundle, '+refs/heads/*:refs/heads/*'],
      { cwd: dir, secrets: ctx.secrets },
    );
    await git(['checkout', '--quiet', '--force', repo.headBranch], {
      cwd: dir,
      secrets: ctx.secrets,
    });
  }
}

/** Runs the saved setup's install commands again: dependencies aren't in a checkpoint. */
async function installAfterRestore(ctx: RunnerContext): Promise<void> {
  // Every repo's runtime versions (the run's saved ones first), before any install command runs.
  await provisionRuntimes(ctx, (repo) => ctx.state.setups.get(repo.runRepoId)?.spec.runtime ?? {});
  for (const repo of ctx.config.repos) {
    const setup = ctx.state.setups.get(repo.runRepoId);
    if (!setup) continue;
    // Downloaded runtime versions aren't in a checkpoint either.
    await prepareToolchain(ctx, repo, setup.spec);
    for (const command of setup.spec.install) {
      progress(ctx, `Installing dependencies in ${repo.fullName}`);
      const r = await runCommand(command, {
        cwd: repoDir(ctx, repo.fullName),
        env: commandEnv(repo, setup.spec, toolchainEnvOf(ctx, repo)),
        secrets: [...ctx.secrets, ...sandboxTokens(ctx.env)],
      });
      if (!r.ok)
        throw new OursError(
          `Installing again after restoring failed in ${repo.fullName}.`,
          'restore',
          { detail: r.output.slice(-500) },
        );
    }
  }
}

/**
 * The phase a restored run resumes at. A context with `config.restore` but nothing restored
 * (some tests) resumes in `running`.
 */
export function resumePhase(ctx: RunnerContext): CheckpointPhase | null {
  if (!ctx.config.restore) return null;
  return ctx.restored?.phase ?? 'running';
}

/** How long downloading and unpacking a checkpoint may take together (run-retry PRD §7.11). */
export const CHECKPOINT_RESTORE_TIMEOUT_MS = 20 * 60_000;

/** The `error` a restore past `CHECKPOINT_RESTORE_TIMEOUT_MS` ends the run with. */
export const RESTORE_TIMED_OUT_MESSAGE = 'Restoring the saved work timed out';

/** A size for the Activity feed: `512 KB`, `25 MB`, `1.8 GB`. */
export function formatBytes(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${bytes} bytes`;
  const shown = value < 10 ? value.toFixed(1).replace(/\.0$/, '') : String(Math.round(value));
  return `${shown} ${units[unit]}`;
}

/**
 * Streams the checkpoint at `url` to a temp file, then hands the file to `restore` (which
 * unpacks it). Both share one time limit (`CHECKPOINT_RESTORE_TIMEOUT_MS`, or
 * `GX_CHECKPOINT_RESTORE_TIMEOUT_MS`): past it the download is aborted, `tar` is killed through
 * the signal, and this rejects with `Restoring the saved work timed out`. Reports
 * "Restoring the saved work (<size>)" and "Restored the saved work" on the Activity feed.
 */
export async function fetchAndRestore(
  ctx: RunnerContext,
  url: string,
  restore: (file: string, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const limitMs =
    ctx.env.GX_CHECKPOINT_RESTORE_TIMEOUT_MS ?? CHECKPOINT_RESTORE_TIMEOUT_MS;
  const controller = new AbortController();
  const { signal } = controller;
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(RESTORE_TIMED_OUT_MESSAGE));
    }, limitMs);
  });
  const tmp = await mkdtemp(join(tmpdir(), 'gx-restore-'));
  const work = (async () => {
    const file = join(tmp, 'checkpoint.tar.gz');
    log.info('checkpoint download started', { limitMs });
    const res = await ctx.api.downloadToFile(url, file, {
      signal,
      onResponse: (bytes) =>
        progress(
          ctx,
          bytes
            ? `Restoring the saved work (${formatBytes(bytes)})`
            : 'Restoring the saved work',
        ),
    });
    const bytes = res.bytes ?? (await stat(file)).size;
    const downloadMs = Date.now() - started;
    await restore(file, signal);
    return { bytes, downloadMs };
  })();
  // Whichever loses the race below is settled here, never left unhandled.
  work.catch(() => {});
  try {
    const { bytes, downloadMs } = await Promise.race([work, timeout]);
    log.info('checkpoint restored', {
      bytes,
      downloadMs,
      ms: Date.now() - started,
    });
    progress(ctx, 'Restored the saved work');
  } catch (err) {
    if (signal.aborted) {
      log.error('restoring the checkpoint timed out', {
        limitMs,
        ms: Date.now() - started,
      });
      throw new Error(RESTORE_TIMED_OUT_MESSAGE);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    await rm(tmp, { recursive: true, force: true });
  }
}
