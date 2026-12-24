import { plainRun } from './slice-words.js';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  JOINT_REPO,
  type ChangedFile,
  type FinishedSliceRepo,
  type PlannedSlice,
  type RunnerEvent,
  type RunnerRepoConfig,
  type TestPlanCaseResult,
} from '@graph-execution-cloud/contracts';
import { redact } from '@graph-execution-cloud/shared';
import type { RunnerContext } from '../context.js';
import { git } from '../git.js';
import { log } from '../log.js';
import { progress } from '../progress.js';
import { repoDir } from '../repos.js';
import { ancestorsOf, sliceBranch, sliceRepoDir } from './slices.js';
import { OursError } from '../errors.js';
import { parseNumstat } from '../engine/fake-engine.js';
import { addSetupFile, mergeResolving } from './wrap-up.js';

/**
 * Finishing a sliced run's slices (stacked-slices PRD §7.6, run-retry PRD §7.8, run redesign R9).
 * Each slice is finished when it passes (`prepareSlice`, the scheduler's `ready` hook), so its PRs
 * open while the run builds:
 * - a root slice (one that stacks on the base in this repo) gets `.gx/setup.json` when the setup
 *   agent made the setup. PRs build on the run's start base SHA: the newer base is never merged;
 * - a child slice needs nothing: its parent passed (and was finished) before it started. Only
 *   when its branch lacks the parent's final branch (a recovery) is that merged
 *   (`mergeResolving`); a conflict the resolver can't fix, or checks that fail afterwards, is an
 *   `OursError`: the slice fails as ours;
 * - one bundle per repo the slice changed (`slice_bundle`), then `slice_ready`.
 * The wrap-up (`wrapUpSlices`) merges and bundles nothing more: failed slices' merged tasks go
 * into one draft PR (the server's), skipped slices get none.
 */

type FinishedRepo = Extract<RunnerEvent, { type: 'finished' }>['repos'][number];

/** The slices in the order a parent always comes before its children (depth, then seq). */
export function rootsDown(slices: PlannedSlice[]): PlannedSlice[] {
  const depth = (s: PlannedSlice) => ancestorsOf(slices, s.seq).length;
  return [...slices].sort((a, b) => depth(a) - depth(b) || a.seq - b.seq);
}

/** The nearest ancestor of `seq` that touches the repo, or undefined (it stacks on the base). */
export function stackParent(
  slices: PlannedSlice[],
  seq: number,
  runRepoId: string,
): number | undefined {
  return ancestorsOf(slices, seq).find((a) =>
    slices.find((s) => s.seq === a)?.repos.includes(runRepoId),
  );
}

async function branchExists(cwd: string, branch: string): Promise<boolean> {
  return git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
    cwd,
  }).then(
    () => true,
    () => false,
  );
}

/**
 * The files the slice's branch changed against its stack base in the repo (run metrics): the
 * parent slice's branch, or the run's base SHA for a root. Undefined when the branch is missing or
 * git fails: metrics never fail the slice.
 */
export async function sliceDiffFiles(
  ctx: RunnerContext,
  slices: PlannedSlice[],
  repo: RunnerRepoConfig,
  seq: number,
): Promise<ChangedFile[] | undefined> {
  try {
    const main = repoDir(ctx, repo.fullName);
    const branch = sliceBranch(repo, seq);
    if (!(await branchExists(main, branch))) return undefined;
    const parent = stackParent(slices, seq, repo.runRepoId);
    const base = parent === undefined ? repo.baseSha : sliceBranch(repo, parent);
    const out = await git(['diff', '--numstat', '--no-renames', base, branch], {
      cwd: main,
    });
    return parseNumstat(out).slice(0, 5000);
  } catch (err) {
    log.warn('could not list the slice’s changed files', {
      slice: seq,
      repo: repo.fullName,
      error: String(err),
    });
    return undefined;
  }
}

/** The slice's worktree of the repo, made again on its branch when it's gone. */
export async function worktreeOf(
  ctx: RunnerContext,
  repo: RunnerRepoConfig,
  seq: number,
): Promise<string> {
  const main = repoDir(ctx, repo.fullName);
  const dir = sliceRepoDir(ctx, seq, repo.fullName);
  if (existsSync(join(dir, '.git'))) {
    await git(['worktree', 'repair', dir], { cwd: main }).catch(() => undefined);
    const ok = await git(['rev-parse', '--git-dir'], { cwd: dir }).then(
      () => true,
      () => false,
    );
    if (ok) return dir;
    await rm(dir, { recursive: true, force: true });
  }
  await mkdir(dirname(dir), { recursive: true });
  await git(['worktree', 'prune'], { cwd: main }).catch(() => undefined);
  await git(['worktree', 'add', '--quiet', dir, sliceBranch(repo, seq)], {
    cwd: main,
  });
  return dir;
}

/** The verdicts of the slice's own engine run in this repo (its cases and its ancestors' it re-ran). */
export function sliceCaseResults(
  ctx: RunnerContext,
  repo: RunnerRepoConfig,
  seq: number,
): TestPlanCaseResult[] {
  const results = ctx.state.sliceStates?.[seq]?.results ?? [];
  const sliceOf = new Map(
    (ctx.state.testCases ?? []).map((c) => [c.id, c.slice]),
  );
  return results
    .filter((c) => c.runRepoId === null || c.runRepoId === repo.runRepoId)
    .map((c) => ({
      id: c.id,
      title: redact(c.title, ctx.secrets),
      repo: c.runRepoId === null ? JOINT_REPO : repo.fullName,
      verdict: c.verdict,
      ...(sliceOf.get(c.id) !== undefined ? { slice: sliceOf.get(c.id)! } : {}),
      ...(c.note ? { note: redact(c.note, ctx.secrets) } : {}),
    }));
}

/** Bundles one slice branch of the repo (`^<base_sha> <branch>`) and uploads it as `slice_bundle`. */
async function bundleOneSlice(
  ctx: RunnerContext,
  repo: RunnerRepoConfig,
  seq: number,
): Promise<string> {
  const cwd = repoDir(ctx, repo.fullName);
  const branch = sliceBranch(repo, seq);
  const tmp = await mkdtemp(join(tmpdir(), 'gx-bundle-'));
  try {
    const file = join(tmp, 'slice.bundle');
    // On the run's base: the server has that commit, so the bundle is complete for it (a child's
    // branch carries its parent's commits, which the server only has squashed).
    await git(['bundle', 'create', '--quiet', file, `^${repo.baseSha}`, branch], {
      cwd,
    });
    progress(
      ctx,
      plainRun(ctx)
        ? `Packaging the changes to ${repo.fullName}`
        : `Packaging slice ${seq}'s changes to ${repo.fullName}`,
    );
    const { key } = await ctx.api.upload(
      { kind: 'slice_bundle', runRepoId: repo.runRepoId, sliceSeq: seq },
      await readFile(file),
    );
    log.info('uploaded the slice’s bundle', { repo: repo.fullName, slice: seq, key });
    return key;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/**
 * Finishes a slice that passed, before its `passed` state (run-retry PRD §7.8): in each repo
 * where it stacks on the base, the setup file (`addSetupFile`); a child slice needs nothing (its
 * parent passed before it started and doesn't change afterwards). Then one `slice_bundle` per
 * repo the slice changed. Returns the `slice_ready` results (`bundleKey: null` for a repo it
 * didn't change). Roots stack on the run's start base SHA. Throws an `OursError` when merging the
 * parent's final branch conflicts and the resolver can't fix it.
 */
export async function prepareSlice(
  ctx: RunnerContext,
  slices: PlannedSlice[],
  seq: number,
): Promise<FinishedSliceRepo[]> {
  const slice = slices.find((s) => s.seq === seq);
  if (!slice) return [];
  const out: FinishedSliceRepo[] = [];
  for (const runRepoId of slice.repos) {
    const repo = ctx.config.repos.find((r) => r.runRepoId === runRepoId);
    if (!repo) continue;
    const main = repoDir(ctx, repo.fullName);
    const branch = sliceBranch(repo, seq);
    if (!(await branchExists(main, branch))) continue;
    const dir = await worktreeOf(ctx, repo, seq);
    const parent = stackParent(slices, seq, runRepoId);
    let setupFileAdded = false;
    let stackBase = repo.baseSha;
    if (parent === undefined) {
      setupFileAdded = await addSetupFile(ctx, repo, dir);
    } else {
      stackBase = sliceBranch(repo, parent);
      const hasParent = await git(
        ['merge-base', '--is-ancestor', stackBase, 'HEAD'],
        { cwd: dir },
      ).then(
        () => true,
        () => false,
      );
      // The parent changed after this slice started (a recovery): merge its final branch.
      if (!hasParent) {
        const merged = await mergeResolving(ctx, repo, {
          cwd: dir,
          ref: stackBase,
          what: `slice ${parent}'s final branch`,
          sliceSeq: seq,
        });
        if (merged !== 'merged')
          throw new OursError(
            `Slice ${seq} conflicts with slice ${parent} in ${repo.fullName} and the conflict could not be resolved.`,
            `slice:${seq}`,
          );
      }
    }
    const changed = await git(['diff', '--quiet', stackBase, branch], {
      cwd: main,
    }).then(
      () => false,
      () => true,
    );
    const bundleKey = changed ? await bundleOneSlice(ctx, repo, seq) : null;
    const testCases = sliceCaseResults(ctx, repo, seq);
    const files = await sliceDiffFiles(ctx, slices, repo, seq);
    out.push({
      sliceSeq: seq,
      runRepoId,
      bundleKey,
      finalBaseSha: repo.baseSha,
      setupFileAdded,
      ...(testCases.length > 0 ? { testCases } : {}),
      ...(files ? { files } : {}),
    });
  }
  return out;
}

/**
 * A slice restored as `passed` that hasn't sent `slice_ready` in this run (it passed before a
 * recovery that lost the event): it is prepared and sent now (the server's handler is idempotent).
 */
export async function sendMissingSliceReady(ctx: RunnerContext): Promise<void> {
  const slices = ctx.state.slices ?? [];
  for (const s of rootsDown(slices)) {
    const rec = ctx.state.sliceStates?.[s.seq];
    if (rec?.state !== 'passed' || rec.ready) continue;
    // A failure is an `OursError` (never swallowed): the slice fails as ours.
    const repos = await prepareSlice(ctx, slices, s.seq);
    ctx.api.emit({ type: 'slice_ready', sliceSeq: s.seq, repos });
    ctx.state.sliceStates = {
      ...ctx.state.sliceStates,
      [s.seq]: { ...rec, ready: true },
    };
  }
}

/**
 * A failed slice's branch in the repo (or an unfinished one's, after the run stopped for the AI
 * provider or was stopped by a hard stop or a cancel), bundled for its draft PR when some of its
 * tasks merged there and it changed something; else null. (A passed slice was bundled when it
 * passed.)
 */
export async function bundleFailedSlice(
  ctx: RunnerContext,
  slices: PlannedSlice[],
  repo: RunnerRepoConfig,
  seq: number,
): Promise<string | null> {
  const state = ctx.state.sliceStates?.[seq]?.state;
  // A slice the AI provider stopped (`ai_unavailable`), or a hard stop or a cancel cut short,
  // didn't end (the scheduler leaves it open), but its merged tasks go into a draft PR all the
  // same (a resume builds the slice again).
  const stoppedEarly =
    (ctx.state.aiUnavailable || ctx.state.stopped) && state !== 'passed' && state !== 'skipped';
  if (state !== 'failed' && !stoppedEarly) return null;
  const merged = [...ctx.state.tasks.values()].some(
    (t) =>
      t.sliceSeq === seq && t.runRepoId === repo.runRepoId && t.state === 'merged',
  );
  if (!merged) return null;
  const main = repoDir(ctx, repo.fullName);
  const branch = sliceBranch(repo, seq);
  if (!(await branchExists(main, branch))) return null;
  const parent = stackParent(slices, seq, repo.runRepoId);
  const base = parent === undefined ? repo.baseSha : sliceBranch(repo, parent);
  const changed = await git(['diff', '--quiet', base, branch], { cwd: main }).then(
    () => false,
    () => true,
  );
  return changed ? bundleOneSlice(ctx, repo, seq) : null;
}

/**
 * Wraps up a sliced run (run-retry PRD §7.8): every passed slice was finished, bundled and sent
 * when it passed (`slice_ready`); one that wasn't in this run (a recovery lost the event) is sent now
 * (`sendMissingSliceReady`). A failed slice with merged tasks is bundled here: its merged tasks go
 * into one draft PR (R9). Skipped slices get none. Returns `finished`'s `repos` and `slices` (each
 * slice repo's own verdicts).
 */
export async function wrapUpSlices(
  ctx: RunnerContext,
): Promise<{ repos: FinishedRepo[]; slices: FinishedSliceRepo[] }> {
  const slices = ctx.state.slices ?? [];
  await sendMissingSliceReady(ctx);
  const out: FinishedSliceRepo[] = [];
  const repos: FinishedRepo[] = [];
  for (const repo of ctx.config.repos) {
    for (const s of slices) {
      if (!s.repos.includes(repo.runRepoId)) continue;
      const testCases = sliceCaseResults(ctx, repo, s.seq);
      const bundleKey = await bundleFailedSlice(ctx, slices, repo, s.seq);
      const files = await sliceDiffFiles(ctx, slices, repo, s.seq);
      out.push({
        sliceSeq: s.seq,
        runRepoId: repo.runRepoId,
        bundleKey,
        setupFileAdded: false,
        finalBaseSha: repo.baseSha,
        ...(testCases.length > 0 ? { testCases } : {}),
        ...(files ? { files } : {}),
      });
    }
    const notDoneReason = ctx.state.notDoneRepos?.find(
      (n) => n.runRepoId === repo.runRepoId,
    )?.reason;
    repos.push({
      runRepoId: repo.runRepoId,
      bundleKey: null,
      finalBaseSha: repo.baseSha,
      setupFileAdded: false,
      ...(notDoneReason ? { notDoneReason } : {}),
    });
  }
  return { repos, slices: out };
}

