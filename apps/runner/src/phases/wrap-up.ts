import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  FinishedSliceRepo,
  FinishReason,
  RunnerEvent,
  RunnerRepoConfig,
  SetupSpec,
} from '@graph-execution-cloud/contracts';
import type { RunnerContext } from '../context.js';
import { redact } from '@graph-execution-cloud/shared';
import { uuidv7 } from 'uuidv7';
import { git } from '../git.js';
import { log } from '../log.js';
import { repoDir } from '../repos.js';
import { newFailures } from '../baseline.js';
import {
  failingTests,
  runCommand,
  STAGES,
  withoutSecretValues,
} from './setup.js';
import { sandboxTokens } from '../env.js';
import { progress } from '../progress.js';
import { toolchainEnvOf } from '../toolchain/index.js';
import { wrapUpSlices } from './wrap-up-slices.js';

/**
 * The end of the run (PRD 6.7, architecture 5.7, run redesign R8). Every run is a sliced build:
 * each passed slice was bundled and sent when it passed (`slice_ready`); the wrap-up bundles each
 * failed slice's merged tasks for its draft PR (`wrapUpSlices`) and reports `finished`. PRs are
 * built on the run's start base SHA; the newer base is never merged (R9). After a `hard_stop` the
 * final review is skipped. Demos are demo sandboxes' job (R13), and pushing and opening PRs is the
 * server's: the sandbox never pushes.
 */

/**
 * A hard stop skips the final review (PRD 7.11). The final review is the engine's own
 * review loop (validate → reviewers → fixer → apply); a stop ends the engine before it.
 */
export const skipsFinalReview = (ctx: RunnerContext): boolean =>
  Boolean(ctx.state.stopped);

/** A conflict gets this long, all attempts included. */
export let CONFLICT_TIMEOUT_MS = 15 * 60_000;
/** Resolving (and checking) a conflict is tried this many times. */
export const CONFLICT_ATTEMPTS = 2;

/** For tests. */
export function setConflictTimeout(ms: number = 15 * 60_000): void {
  CONFLICT_TIMEOUT_MS = ms;
}

type FinishedRepo = Extract<RunnerEvent, { type: 'finished' }>['repos'][number];

const SETUP_FILE = join('.gx', 'setup.json');

export function setupOf(ctx: RunnerContext, repo: RunnerRepoConfig) {
  return (
    ctx.state.setups.get(repo.runRepoId) ??
    (repo.savedSetup
      ? { spec: repo.savedSetup, baselineFailures: [] }
      : null)
  );
}

/** Runs install, build, lint and test; a test or lint failure already in the baseline doesn't count. */
async function runRepoChecks(
  ctx: RunnerContext,
  repo: RunnerRepoConfig,
  cwd: string,
  what: string,
): Promise<{ ok: boolean; failed: string | null }> {
  const setup = setupOf(ctx, repo);
  if (!setup) return { ok: true, failed: null };
  const spec: SetupSpec = setup.spec;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...toolchainEnvOf(ctx, repo),
    ...spec.env,
    ...repo.secrets,
    CI: 'true',
  };
  const secrets = [...ctx.secrets, ...sandboxTokens(ctx.env)];
  progress(ctx, `Checking ${repo.fullName} again with ${what}`);
  for (const stage of STAGES) {
    for (const command of spec[stage]) {
      log.info('checking the merge', {
        repo: repo.fullName,
        stage,
        command,
      });
      const r = await runCommand(command, {
        cwd,
        env,
        secrets,
        ...(stage === 'test' ? { keepLines: 20_000 } : {}),
      });
      if (r.ok) continue;
      // Lint and tests may fail as they did before the run; install and build may not.
      if (stage === 'lint' || stage === 'test') {
        const failing = stage === 'test' ? failingTests(command, r.output) : [command];
        if (newFailures(failing, setup.baselineFailures).length === 0) continue;
      }
      return { ok: false, failed: command };
    }
  }
  return { ok: true, failed: null };
}

async function conflictedFiles(cwd: string): Promise<string[]> {
  const out = await git(['diff', '--name-only', '--diff-filter=U'], { cwd });
  return out.split('\n').filter(Boolean);
}

async function isMerging(cwd: string): Promise<boolean> {
  return git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { cwd }).then(
    () => true,
    () => false,
  );
}

function withDeadline<T>(p: Promise<T>, deadline: number): Promise<T> {
  const ms = Math.max(0, deadline - Date.now());
  let timer: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('Resolving the conflict took too long')),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Merges `ref` (a slice's parent branch) into the branch checked out in `cwd`. On a conflict the
 * conflict resolver resolves it and the checks run again, at most `CONFLICT_ATTEMPTS` times within
 * `CONFLICT_TIMEOUT_MS`. `merged`: the merge is in; `unresolved`: the conflict couldn't be
 * resolved, the merge is undone; `failed`: the merge failed for another reason, undone.
 * The caller fails the slice as ours when it isn't `merged`.
 */
export async function mergeResolving(
  ctx: RunnerContext,
  repo: RunnerRepoConfig,
  input: { cwd: string; ref: string; what: string; sliceSeq?: number },
): Promise<'merged' | 'unresolved' | 'failed'> {
  const { cwd, ref } = input;
  const startedAt = new Date();
  let files: string[] = [];
  let attempts = 0;
  let detail: string | null = null;
  // One `merge_recorded` per merge (run metrics); it never fails the merge.
  const record = (result: 'merged' | 'unresolved' | 'failed') => {
    try {
      ctx.api.emit({
        type: 'merge_recorded',
        key: `slice:${input.sliceSeq ?? 0}:${repo.runRepoId}:${uuidv7()}`,
        kind: 'parent_into_slice',
        runRepoId: repo.runRepoId,
        ...(input.sliceSeq !== undefined ? { sliceSeq: input.sliceSeq } : {}),
        sourceRef: ref.slice(0, 500),
        targetRef: null,
        conflicted: files.length > 0,
        conflictedFiles: files.slice(0, 500),
        outcome:
          result === 'failed'
            ? 'failed'
            : result === 'unresolved'
              ? 'unresolved'
              : files.length > 0
                ? 'resolved'
                : 'clean',
        resolverAttempts: attempts,
        detail: detail === null ? null : redact(detail, ctx.secrets).slice(0, 2000),
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
      });
    } catch (err) {
      log.warn('could not record the merge', { error: String(err) });
    }
    return result;
  };
  const before = (await git(['rev-parse', 'HEAD'], { cwd })).trim();
  const deadline = Date.now() + CONFLICT_TIMEOUT_MS;
  const undo = async () => {
    if (await isMerging(cwd))
      await git(['merge', '--abort'], { cwd }).catch(() => {});
    await git(['reset', '--quiet', '--hard', before], { cwd });
  };

  for (let attempt = 1; attempt <= CONFLICT_ATTEMPTS; attempt++) {
    const clean = await git(['merge', '--quiet', '--no-edit', ref], {
      cwd,
    }).then(
      () => true,
      () => false,
    );
    if (clean) return record('merged');
    const conflicted = await conflictedFiles(cwd);
    if (conflicted.length === 0) {
      // The merge failed for another reason than a conflict.
      log.warn('merging failed', { repo: repo.fullName, what: input.what });
      await undo();
      detail = 'The merge failed without a conflict.';
      return record('failed');
    }
    files = [...new Set([...files, ...conflicted])];
    attempts = attempt;
    log.info('the merge conflicts, resolving', {
      repo: repo.fullName,
      what: input.what,
      files: conflicted,
      attempt,
    });
    try {
      await withDeadline(
        ctx.agents.conflictResolver.resolve({
          repoDir: cwd,
          prd: ctx.config.prd,
          conflictedFiles: conflicted,
        }),
        deadline,
      );
      if (await isMerging(cwd))
        throw new Error('The conflict resolver left the merge unfinished');
      const checks = await withDeadline(
        runRepoChecks(ctx, repo, cwd, input.what),
        deadline,
      );
      if (!checks.ok)
        throw new Error(`${checks.failed} failed after resolving the conflict`);
      log.info('resolved the conflict', {
        repo: repo.fullName,
        what: input.what,
      });
      return record('merged');
    } catch (err) {
      detail = err instanceof Error ? err.message : String(err);
      log.warn('resolving the conflict failed', {
        repo: repo.fullName,
        what: input.what,
        attempt,
        error: String(err),
      });
      await undo();
      if (Date.now() >= deadline) break;
    }
  }
  return record('unresolved');
}

/** Commits `.gx/setup.json` when the setup agent made the setup and the repo has none. */
export async function addSetupFile(
  ctx: RunnerContext,
  repo: RunnerRepoConfig,
  cwd: string = repoDir(ctx, repo.fullName),
): Promise<boolean> {
  const setup = ctx.state.setups.get(repo.runRepoId);
  if (setup?.source !== 'agent') return false;
  if (existsSync(join(cwd, SETUP_FILE))) return false;
  await mkdir(join(cwd, '.gx'), { recursive: true });
  const spec = withoutSecretValues(setup.spec, ctx.secrets);
  await writeFile(join(cwd, SETUP_FILE), `${JSON.stringify(spec, null, 2)}\n`);
  await git(['add', '--', SETUP_FILE], { cwd });
  await git(['commit', '--quiet', '-m', 'Add gx setup file'], { cwd });
  log.info('added the setup file', { repo: repo.fullName });
  return true;
}

/** `done`, or `partial` with its reason when a task was dropped or isn't done. */
export function outcomeOf(ctx: RunnerContext): {
  outcome: 'done' | 'partial';
  reason?: FinishReason;
} {
  // A cancelled run always ends partly done (PRD 7.12): its PRs are drafts.
  if (ctx.state.stopReason === 'user_cancelled')
    return { outcome: 'partial', reason: 'user_cancelled' };
  // A repo whose test case still fails isn't done either (PRD §7.4).
  const unfinished =
    ctx.state.notDone.length > 0 ||
    (ctx.state.notDoneRepos?.length ?? 0) > 0 ||
    [...ctx.state.tasks.values()].some(
      (t) => t.state === 'dropped' || t.state === 'not_done',
    );
  if (!unfinished) return { outcome: 'done' };
  const reason = ctx.state.stopReason;
  return reason ? { outcome: 'partial', reason } : { outcome: 'partial' };
}

/** Reports `finished` and waits until the server has it. */
export async function finish(
  ctx: RunnerContext,
  repos: FinishedRepo[],
  slices?: FinishedSliceRepo[],
): Promise<void> {
  const { outcome, reason } = outcomeOf(ctx);
  ctx.api.emit({
    type: 'finished',
    outcome,
    ...(reason ? { reason } : {}),
    notDone: [...new Set(ctx.state.notDone)],
    repos,
    ...(slices ? { slices } : {}),
    ...(ctx.state.testPlan ? { testPlan: ctx.state.testPlan } : {}),
  });
  await ctx.api.flush();
  log.info('finished', { outcome, reason: reason ?? null });
}

export async function wrapUpPhase(ctx: RunnerContext): Promise<void> {
  ctx.state.phase = 'opening_prs';
  ctx.api.emit({ type: 'phase', phase: 'opening_prs' });
  const { repos, slices } = await wrapUpSlices(ctx);
  await finish(ctx, repos, slices);
}
