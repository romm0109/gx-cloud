import { plainRun } from './slice-words.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DemoJobConfig } from '@graph-execution-cloud/contracts';
import type { RunnerContext } from '../context.js';
import { OursError } from '../errors.js';
import { git } from '../git.js';
import { log } from '../log.js';
import { progress } from '../progress.js';
import { repoDir } from '../repos.js';
import { clonePhase } from './clone.js';
import { demoStep, DEMO_TIMEOUT_MS, type DemoRepo } from './demo.js';
import { createDemoMedia } from './demo-media.js';
import { readRepoFile, runtimeBeforeSetup } from './setup.js';
import { provisionRuntimes } from '../toolchain/downloads.js';
import { installRepo } from './slice-job.js';
import { sliceBranch } from './slices.js';

/**
 * A demo sandbox's job (run redesign R13): records the demo of one passed slice, alone in its
 * sandbox, so no other agent's app or engine shares it. Clone, fetch the slice's code bundles and
 * check out its branch, install, record the demo (`demoStep`: the demo agent, the secret checks
 * on the media, the uploads), report `demo_finished` with the slice's `sliceSeq`, exit. A failure
 * before the demo (clone, bundle, install) is the runner's error: the server counts it as a
 * failed demo attempt.
 */

/** Whether this sandbox records one slice's demo. */
export const isDemoJob = (ctx: Pick<RunnerContext, 'config'>): boolean =>
  ctx.config.job === 'demo' && Boolean(ctx.config.demo);

const demoOf = (ctx: RunnerContext): DemoJobConfig => {
  const demo = ctx.config.demo;
  if (!demo) throw new OursError('A demo sandbox got no slice to show', 'demo_init');
  return demo;
};

/** When the job started: the demo's budget counts from here, as the server's deadline does. */
let startedAt = Date.now();

/**
 * Sets the run's state from the demo's config: only the slice's repos, the slice's part of the PRD
 * (the demo agent shows that slice), and its tasks for the demo agent.
 */
export async function demoInitPhase(ctx: RunnerContext): Promise<void> {
  startedAt = Date.now();
  const demo = demoOf(ctx);
  const repoIds = new Set(demo.repos.map((r) => r.runRepoId));
  ctx.config = {
    ...ctx.config,
    prd: demo.prdExcerpt ?? ctx.config.prd,
    repos: ctx.config.repos.filter((r) => repoIds.has(r.runRepoId)),
  };
  ctx.state.tasks.clear();
  for (const t of demo.tasks)
    ctx.state.tasks.set(t.engineTaskId, {
      ...t,
      sliceSeq: demo.seq,
      state: 'merged',
    });
  ctx.state.phase = 'running';
  progress(
    ctx,
    plainRun(ctx) ? 'Recording the demo' : `Recording the demo of slice ${demo.seq} (${demo.title})`,
  );
}

/**
 * Fetches each repo's slice bundle (and its parent slice's, so the demo counts only the slice's
 * own changes) into the clone and checks out the slice's branch.
 */
export async function demoBasePhase(ctx: RunnerContext): Promise<void> {
  const demo = demoOf(ctx);
  for (const entry of demo.repos) {
    const repo = ctx.config.repos.find((r) => r.runRepoId === entry.runRepoId);
    if (!repo) continue;
    const cwd = repoDir(ctx, repo.fullName);
    const tmp = await mkdtemp(join(tmpdir(), 'gx-demo-bundle-'));
    try {
      progress(
        ctx,
        plainRun(ctx)
          ? `Applying the changes to ${repo.fullName}`
          : `Applying slice ${demo.seq}'s changes to ${repo.fullName}`,
      );
      const bundles = [
        ...(entry.parent ? [{ url: entry.parent.url, seq: entry.parent.sliceSeq }] : []),
        { url: entry.url, seq: demo.seq },
      ];
      for (const [i, b] of bundles.entries()) {
        const file = join(tmp, `${i}.bundle`);
        await ctx.api.downloadToFile(b.url, file);
        await git(['fetch', '--quiet', file, '+refs/heads/*:refs/heads/*'], {
          cwd,
          secrets: ctx.secrets,
        });
      }
      const branch = sliceBranch(repo, demo.seq);
      await git(['checkout', '--quiet', '--force', branch], { cwd, secrets: ctx.secrets });
      log.info('checked out the slice for its demo', { repo: repo.fullName, slice: demo.seq });
    } catch (err) {
      throw new OursError(
        `Couldn't apply slice ${demo.seq}'s changes to ${repo.fullName}: ${String(err)}`,
        'demo_base',
        { cause: err },
      );
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
}

/**
 * Each repo's setup (its `.gx/setup.json` on the slice's branch, else the saved commands, else the
 * setup agent), then its install, so the demo agent can start the app.
 */
export async function demoSetupPhase(ctx: RunnerContext): Promise<void> {
  // Every repo's runtime versions, before any install command or the setup agent runs.
  await provisionRuntimes(ctx, (repo) => runtimeBeforeSetup(ctx, repo));
  for (const repo of ctx.config.repos) {
    const dir = repoDir(ctx, repo.fullName);
    const fromFile = await readRepoFile(dir, repo.fullName);
    const spec = fromFile ?? repo.savedSetup ?? (await ctx.agents.setup.detect(dir));
    ctx.state.setups.set(repo.runRepoId, {
      spec,
      baselineFailures: repo.baselineFailures,
      source: fromFile ? 'repo_file' : repo.savedSetup ? 'saved' : 'agent',
    });
    await installRepo(ctx, repo, spec, 'demo_setup');
  }
}

/**
 * Records the slice's demo within what is left of its budget, reports it (`demo_finished`, never
 * thrown: a failed demo is a `skipped` result with its reason), and ends the job.
 */
export async function demoRecordPhase(ctx: RunnerContext): Promise<void> {
  const demo = demoOf(ctx);
  const repos: DemoRepo[] = demo.repos.flatMap((entry) => {
    const repo = ctx.config.repos.find((r) => r.runRepoId === entry.runRepoId);
    if (!repo) return [];
    return [
      {
        repo,
        finalBaseSha: entry.parent ? sliceBranch(repo, entry.parent.sliceSeq) : repo.baseSha,
      },
    ];
  });
  const budget = Math.max(
    0,
    Math.min(demo.budgetMs, DEMO_TIMEOUT_MS) - (Date.now() - startedAt),
  );
  const { result } = await demoStep(ctx, repos, budget, createDemoMedia(ctx.env), {
    slice: { seq: demo.seq, title: demo.title, summary: demo.summary },
    workDir: join(ctx.workdir, '.demo'),
  });
  if (result)
    ctx.api.emit({ type: 'demo_finished', sliceSeq: demo.seq, demo: result, repos: [] });
  await ctx.api.flush();
  ctx.state.jobDone = true;
  log.info('the demo job is done', { slice: demo.seq, status: result?.status ?? null });
}

/** The demo job's phases, in order. */
export const DEMO_JOB_PHASES = [
  demoInitPhase,
  clonePhase,
  demoBasePhase,
  demoSetupPhase,
  demoRecordPhase,
];
