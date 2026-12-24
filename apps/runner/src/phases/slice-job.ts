import { plainRun } from './slice-words.js';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type {
  FinishedSliceRepo,
  PlannedSlice,
  RunnerRepoConfig,
  SetupSpec,
} from '@graph-execution-cloud/contracts';
import type { RunnerContext } from '../context.js';
import type { PlannedTestCase } from '../agents/types.js';
import { scenarioPhaseDelay } from '../agents/scenario.js';
import { OursError } from '../errors.js';
import { git } from '../git.js';
import { log } from '../log.js';
import { progress } from '../progress.js';
import { repoDir } from '../repos.js';
import { provisionRuntimes } from '../toolchain/downloads.js';
import { prepareToolchain, toolchainEnvOf } from '../toolchain/index.js';
import { bundlePath } from '../checkpoint.js';
import { clonePhase } from './clone.js';
import { runPhase } from './run.js';
import { commandEnv, readRepoFile, runCommand, runtimeBeforeSetup } from './setup.js';
import { sliceBranch } from './slices.js';
import { sandboxTokens } from '../env.js';
import {
  bundleFailedSlice,
  sliceCaseResults,
  sliceDiffFiles,
} from './wrap-up-slices.js';

/**
 * A slice sandbox's job (R4): clone, apply the parent's code bundle, install, build the slice (one
 * engine run per repo, the slice scheduler of `slices.ts` with only this slice left to run), run
 * the slice's tests (joint tests too on several repos), upload the slice's code bundle (the
 * scheduler's `ready` hook), report `slice_finished`, exit. The slice, its tasks, its PRD excerpt,
 * its test cases and its base come from the hello config (`config.slice`).
 */

const exec = promisify(execFile);

/** Whether this sandbox builds one slice. */
export const isSliceJob = (ctx: Pick<RunnerContext, 'config'>): boolean =>
  ctx.config.job === 'slice' && Boolean(ctx.config.slice);

/**
 * Sets the run's state from the slice's config: its tasks, test cases and the slices list (the
 * ancestors are stand-ins that passed), and keeps only the repos the slice touches.
 */
export async function sliceInitPhase(ctx: RunnerContext): Promise<void> {
  const slice = ctx.config.slice;
  if (!slice) throw new OursError('A slice sandbox got no slice', 'slice_init');
  ctx.config = {
    ...ctx.config,
    repos: ctx.config.repos.filter((r) => slice.repos.includes(r.runRepoId)),
  };
  ctx.state.tasks.clear();
  for (const t of slice.tasks)
    ctx.state.tasks.set(t.engineTaskId, {
      ...t,
      sliceSeq: slice.seq,
      state: 'not_started',
    });
  ctx.state.testCases = slice.testCases.map(
    (c): PlannedTestCase => ({
      ...c,
      steps: [...c.steps],
    }),
  );
  const own: PlannedSlice = {
    seq: slice.seq,
    title: slice.title,
    summary: slice.summary,
    parentSeq: slice.parentSeq,
    repos: slice.repos,
    ...(slice.prdExcerpt ? { prdExcerpt: slice.prdExcerpt } : {}),
  };
  ctx.state.slices = [
    ...slice.ancestors.map(
      (a): PlannedSlice => ({
        seq: a.seq,
        title: a.title,
        summary: a.summary,
        parentSeq: a.parentSeq,
        repos: a.repos,
      }),
    ),
    own,
  ].sort((a, b) => a.seq - b.seq);
  // Its ancestors passed (and were published) before this slice started.
  ctx.state.sliceStates = Object.fromEntries(
    slice.ancestors.map((a) => [
      a.seq,
      { state: 'passed' as const, ready: true },
    ]),
  );
  ctx.state.phase = 'running';
  progress(ctx, plainRun(ctx) ? 'Building the changes' : `Building slice ${slice.seq} (${slice.title})`);
}

/** Downloads each base bundle and fetches its branches into the repo's clone. */
export async function sliceBasePhase(ctx: RunnerContext): Promise<void> {
  const slice = ctx.config.slice!;
  for (const base of slice.bases) {
    const repo = ctx.config.repos.find((r) => r.runRepoId === base.runRepoId);
    if (!repo) continue;
    const tmp = await mkdtemp(join(tmpdir(), 'gx-base-'));
    try {
      const file = join(tmp, 'base.bundle');
      progress(ctx, `Applying slice ${base.sliceSeq}'s changes to ${repo.fullName}`);
      await ctx.api.downloadToFile(base.url, file);
      const cwd = repoDir(ctx, repo.fullName);
      await git(['fetch', '--quiet', file, '+refs/heads/*:refs/heads/*'], {
        cwd,
        secrets: ctx.secrets,
      });
      const branch = sliceBranch(repo, base.sliceSeq);
      await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
        cwd,
      }).catch(() => {
        throw new OursError(
          `Slice ${base.sliceSeq}'s bundle has no branch ${branch} for ${repo.fullName}.`,
          'slice_base',
        );
      });
      log.info('applied the parent’s bundle', {
        repo: repo.fullName,
        slice: base.sliceSeq,
      });
    } catch (err) {
      if (err instanceof OursError) throw err;
      throw new OursError(
        `Couldn't apply slice ${base.sliceSeq}'s changes to ${repo.fullName}: ${String(err)}`,
        'slice_base',
        { cause: err },
      );
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
}

/**
 * A replacement slice sandbox (R5) restores its slice's latest checkpoint: the branches the slice
 * made come back from the bundles, and the tasks the server lists as merged are merged. In-progress
 * tasks start again. Does nothing for a first sandbox.
 */
export async function sliceRestorePhase(ctx: RunnerContext): Promise<void> {
  const restore = ctx.config.restore;
  const slice = ctx.config.slice;
  if (!restore || !slice) return;
  const merged = new Set(restore.mergedEngineTaskIds);
  const tmp = await mkdtemp(join(tmpdir(), 'gx-slice-restore-'));
  try {
    progress(ctx, plainRun(ctx) ? 'Restoring the saved work' : `Restoring slice ${slice.seq}'s saved work`);
    const archive = join(tmp, 'checkpoint.tar.gz');
    await ctx.api.downloadToFile(restore.checkpointUrl, archive);
    await exec('tar', ['-xzf', archive, '-C', tmp, '--exclude=./state.json'], {
      maxBuffer: 16 * 1024 * 1024,
    });
    for (const repo of ctx.config.repos) {
      const bundle = join(tmp, bundlePath(repo.runRepoId));
      if (!existsSync(bundle)) continue;
      const branch = sliceBranch(repo, slice.seq);
      const cwd = repoDir(ctx, repo.fullName);
      // A repo the slice hadn't touched yet has no such branch in the bundle: nothing to restore there.
      await git(
        ['fetch', '--quiet', bundle, `+refs/heads/${branch}:refs/heads/${branch}`],
        { cwd, secrets: ctx.secrets },
      ).catch((err) =>
        log.info('no branch of the slice in the checkpoint', {
          repo: repo.fullName,
          error: String(err).slice(0, 200),
        }),
      );
      await bringInEngineWork(ctx, cwd, bundle, branch);
    }
  } catch (err) {
    throw new OursError(
      `Couldn't restore slice ${slice.seq}'s checkpoint: ${String(err)}`,
      'slice_restore',
      { cause: err },
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  await checkMergedWorkRestored(ctx, slice.seq, merged);
  for (const t of ctx.state.tasks.values())
    if (merged.has(t.engineTaskId)) t.state = 'merged';
  log.info('restored the slice checkpoint', {
    slice: slice.seq,
    merged: merged.size,
  });
}

/** Where the checkpoint's engine branches are fetched to: out of `refs/heads`, so no engine run sees them. */
const RESTORED_ENGINE_REFS = 'refs/gx-restored/graph';

/**
 * Mid-run, merged tasks sit on the engine's integration branch (`graph/<engine run>`): the slice
 * branch only gets them when the engine run ends (`bringIn`). So the slice branch alone in a
 * checkpoint misses every task merged since the slice started. This fetches the checkpoint's
 * `graph/*` branches and fast-forwards the slice branch to the one with the most work on it
 * (one that builds on the slice branch), so the new engine run starts from the merged work.
 */
export async function bringInEngineWork(
  ctx: Pick<RunnerContext, 'secrets'>,
  cwd: string,
  bundle: string,
  branch: string,
): Promise<void> {
  const hasBranch = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
    cwd,
  }).then(
    () => true,
    () => false,
  );
  if (!hasBranch) return;
  try {
    await git(
      ['fetch', '--quiet', bundle, `+refs/heads/graph/*:${RESTORED_ENGINE_REFS}/*`],
      { cwd, secrets: ctx.secrets },
    );
    const refs = (
      await git(['for-each-ref', '--format=%(refname)', `${RESTORED_ENGINE_REFS}/`], { cwd })
    )
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    let best: { ref: string; ahead: number } | null = null;
    for (const ref of refs) {
      const buildsOn = await git(['merge-base', '--is-ancestor', `refs/heads/${branch}`, ref], {
        cwd,
      }).then(
        () => true,
        () => false,
      );
      if (!buildsOn) continue;
      const ahead = Number(
        (await git(['rev-list', '--count', `refs/heads/${branch}..${ref}`], { cwd })).trim(),
      );
      if (ahead > 0 && (!best || ahead > best.ahead)) best = { ref, ahead };
    }
    if (best) {
      // The slice branch isn't checked out in the main clone (its worktree comes later).
      await git(['update-ref', `refs/heads/${branch}`, best.ref], { cwd });
      log.info('brought the engine’s merged work onto the slice branch', {
        branch,
        from: best.ref,
        commits: best.ahead,
      });
    }
  } finally {
    const left = await git(['for-each-ref', '--format=%(refname)', `${RESTORED_ENGINE_REFS}/`], {
      cwd,
    }).then(
      (r) => r.split('\n').map((l) => l.trim()).filter(Boolean),
      () => [] as string[],
    );
    for (const ref of left)
      await git(['update-ref', '-d', ref], { cwd }).catch(() => undefined);
  }
}

/**
 * The server lists tasks as merged, so they won't run again. If none of their work came back
 * (the slice branch has nothing past where the slice started), the run can't go on honestly: the
 * next task would find its prerequisites missing. That is our fault, never a question for the user.
 */
async function checkMergedWorkRestored(
  ctx: RunnerContext,
  seq: number,
  merged: Set<string>,
): Promise<void> {
  const own = [...ctx.state.tasks.values()].filter((t) => merged.has(t.engineTaskId));
  if (own.length === 0) return;
  for (const repo of ctx.config.repos) {
    if (!own.some((t) => t.runRepoId === repo.runRepoId)) continue;
    const cwd = repoDir(ctx, repo.fullName);
    const branch = sliceBranch(repo, seq);
    const base = ctx.config.slice?.bases.find((b) => b.runRepoId === repo.runRepoId);
    const start = base ? `refs/heads/${sliceBranch(repo, base.sliceSeq)}` : repo.baseSha;
    const ahead = await git(['rev-list', '--count', `${start}..refs/heads/${branch}`], { cwd }).then(
      (r) => Number(r.trim()),
      () => 0,
    );
    if (ahead === 0)
      throw new OursError(
        `The saved work of slice ${seq} couldn't be restored in ${repo.fullName}: tasks are recorded as merged, but their changes are missing.`,
        'slice_restore',
      );
  }
}

/**
 * The slice's setup: each repo's commands (its `.gx/setup.json`, else the saved commands the
 * main sandbox found, else the setup agent) and the baseline failures the main sandbox recorded.
 * Runs install in the clone, so the slice's checks have their dependencies. A failing install is
 * ours: the repo installed in the main sandbox.
 */
export async function sliceSetupPhase(ctx: RunnerContext): Promise<void> {
  // Every repo's runtime versions, before any install command or the setup agent runs.
  await provisionRuntimes(ctx, (repo) => runtimeBeforeSetup(ctx, repo));
  for (const repo of ctx.config.repos) {
    const dir = repoDir(ctx, repo.fullName);
    const fromFile = await readRepoFile(dir, repo.fullName);
    const spec =
      fromFile ?? repo.savedSetup ?? (await ctx.agents.setup.detect(dir));
    ctx.state.setups.set(repo.runRepoId, {
      spec,
      baselineFailures: repo.baselineFailures,
      // As the main sandbox's setup found it: the agent's setup is added to the first slice's PR.
      source:
        repo.setupSource ??
        (fromFile ? 'repo_file' : repo.savedSetup ? 'saved' : 'agent'),
    });
    await installRepo(ctx, repo, spec);
  }
}

/** Runs the repo's install commands in its clone; a failing one is ours (`step`). */
export async function installRepo(
  ctx: RunnerContext,
  repo: RunnerRepoConfig,
  spec: Pick<SetupSpec, 'install' | 'env' | 'runtime'>,
  step = 'slice_setup',
): Promise<void> {
  await prepareToolchain(ctx, repo, spec);
  for (const command of spec.install) {
    progress(ctx, `Installing dependencies in ${repo.fullName}`);
    const r = await runCommand(command, {
      cwd: repoDir(ctx, repo.fullName),
      env: commandEnv(repo, spec, toolchainEnvOf(ctx, repo)),
      secrets: [...ctx.secrets, ...sandboxTokens(ctx.env)],
    });
    if (!r.ok)
      throw new OursError(
        `\`${command}\` failed in ${repo.fullName} although it passed when the run was set up.`,
        step,
        { detail: r.output.slice(-1500) },
      );
  }
}

/**
 * Reports the slice's end: `passed` or `failed`, each repo's result (a passed slice's from
 * `slice_ready`; a failed slice's merged tasks are bundled for its draft PR), then marks the job
 * done so the runner exits.
 */
export async function sliceFinishPhase(ctx: RunnerContext): Promise<void> {
  const slice = ctx.config.slice!;
  // The fake scenario's `slowPhase: slice_finish`: the bundles are saved, `slice_finished` waits.
  const delay = scenarioPhaseDelay(ctx.scenario, 'slice_finish');
  if (delay > 0) await new Promise((r) => setTimeout(r, delay));
  const passed = await reportSliceFinished(ctx, slice.seq, ctx.config.repos);
  ctx.state.jobDone = true;
  log.info('the slice job is done', { slice: slice.seq, state: passed ? 'passed' : 'failed' });
}

/**
 * Sends `slice_finished` for slice `seq`, built in `repos` (its repos): `passed` or `failed`, each
 * repo's result (a passed slice's from `slice_ready`; a failed slice's merged tasks are bundled for
 * its draft PR). Returns whether it passed. A slice sandbox's last step, and the end of a Codex
 * subscription run's `build_slice` in the main sandbox.
 */
export async function reportSliceFinished(
  ctx: RunnerContext,
  seq: number,
  repos: RunnerRepoConfig[],
  /** Called just before the event goes out (the main sandbox's step is over then). */
  beforeEmit: () => void = () => {},
): Promise<boolean> {
  const rec = ctx.state.sliceStates?.[seq];
  const passed = rec?.state === 'passed';
  let results: FinishedSliceRepo[];
  if (passed) {
    // `slice_ready` went out before the slice's verdicts were known: they are added now.
    results = (ctx.state.sliceReady?.[seq] ?? []).map((r) => {
      const repo = repos.find((x) => x.runRepoId === r.runRepoId);
      const testCases = repo ? sliceCaseResults(ctx, repo, seq) : [];
      return testCases.length > 0 ? { ...r, testCases } : r;
    });
  } else {
    const all = ctx.state.slices ?? [];
    results = [];
    for (const repo of repos) {
      const testCases = sliceCaseResults(ctx, repo, seq);
      const bundleKey = await bundleFailedSlice(ctx, all, repo, seq);
      const files = await sliceDiffFiles(ctx, all, repo, seq);
      results.push({
        sliceSeq: seq,
        runRepoId: repo.runRepoId,
        bundleKey,
        setupFileAdded: false,
        finalBaseSha: repo.baseSha,
        ...(testCases.length > 0 ? { testCases } : {}),
        ...(files ? { files } : {}),
      });
    }
  }
  const reason = passed
    ? undefined
    : (rec?.reason ??
      (ctx.state.stopReason
        ? 'The run stopped before the slice finished.'
        : `Slice ${seq} didn't finish.`));
  beforeEmit();
  ctx.api.emit({
    type: 'slice_finished',
    sliceSeq: seq,
    state: passed ? 'passed' : 'failed',
    ...(reason ? { reason } : {}),
    repos: results,
  });
  await ctx.api.flush();
  return passed;
}

/** The slice job's phases, in order. */
export const SLICE_JOB_PHASES = [
  sliceInitPhase,
  clonePhase,
  sliceBasePhase,
  sliceRestorePhase,
  sliceSetupPhase,
  runPhase,
  sliceFinishPhase,
];
