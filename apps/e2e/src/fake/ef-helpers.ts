// Helpers for groups E (hours) and F (GitHub trouble).
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runRepos, sliceRepos, slices, usageDays } from '@graph-execution-cloud/db';
import { expect, type Page } from '@playwright/test';
import { asc, eq, sql } from 'drizzle-orm';
import { notifications, runRow, runUuid, taskRows, userIdOf } from '../db.js';
import { failApi, restoreRepo } from '../faults.js';
import type { E2EUser } from '../gate.js';
import { RunPage, type StartRunOptions } from '../pages/index.js';
import { onboard } from '../setup.js';
import { SEEDED_REPOS, type Stack } from '../stack.js';

const run = promisify(execFile);
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
/** The Free plan's working hours a day (`limits.ts`). */
export const FREE_DAILY_MS = 8 * HOUR;

type RunStatus = Awaited<ReturnType<typeof runRow>>['status'];

/** Signs up, connects GitHub, starts a run from `opts` and opens its page. */
export async function startRun(
  page: Page,
  stack: Stack,
  user: E2EUser,
  opts: Omit<StartRunOptions, 'provider' | 'accessMode'> & { slicePrs?: boolean },
): Promise<{ runId: string; run: RunPage; start: (o: StartRunOptions) => Promise<string> }> {
  const starter = await onboard(page, stack, user, { repos: opts.repos });
  const runId = await starter.start({ provider: 'claude', accessMode: 'api_key', slicePrs: false, ...opts });
  const run = new RunPage(page);
  await run.goto(runId);
  return { runId, run, start: (o) => starter.start(o) };
}

/** Waits until the run's row has one of `statuses`. */
export async function waitForStatus(
  stack: Stack,
  runId: string,
  statuses: RunStatus[],
  timeout = 3 * 60_000,
): Promise<void> {
  await expect
    .poll(async () => statuses.includes((await runRow(stack, runId)).status), {
      message: `run ${runId} reaches ${statuses.join(' or ')}`,
      timeout,
    })
    .toBe(true);
}

/** Waits until the run counts working hours (`compute_counting_since` is set): it is building. */
export async function waitForCounting(stack: Stack, runId: string): Promise<void> {
  await expect
    .poll(async () => (await runRow(stack, runId)).computeCountingSince !== null, {
      message: `run ${runId} counts working hours`,
      timeout: 3 * 60_000,
    })
    .toBe(true);
}

/** Waits until `n` of the run's tasks are merged. */
export async function waitForMergedTasks(stack: Stack, runId: string, n: number): Promise<void> {
  await expect
    .poll(async () => (await taskRows(stack, runId)).filter((t) => t.state === 'merged').length, {
      message: `${n} merged tasks in run ${runId}`,
      timeout: 3 * 60_000,
    })
    .toBeGreaterThanOrEqual(n);
}

/** The server clock's UTC day (`YYYY-MM-DD`). */
export async function today(stack: Stack): Promise<string> {
  return (await stack.syncClock()).toISOString().slice(0, 10);
}

/**
 * Records `ms` more working time for the run today (`usage_days`), as if it had built that long:
 * the user's hours today are what all their runs used.
 */
export async function useHours(stack: Stack, runId: string, ms: number): Promise<void> {
  const { userId } = await runRow(stack, runId);
  const day = await today(stack);
  await stack.db
    .insert(usageDays)
    .values({ userId, runId: runUuid(runId), day, ms })
    .onConflictDoUpdate({
      target: [usageDays.runId, usageDays.day],
      set: { ms: sql`${usageDays.ms} + excluded.ms` },
    });
}

/** The user's notifications of `kind`, oldest first. */
export async function notificationsOfKind(stack: Stack, user: E2EUser, kind: string) {
  const all = await notifications(stack, await userIdOf(stack, user.email));
  return all.filter((n) => n.kind === kind);
}

/** The run's slice repos with their slice's seq and repo name, by seq. */
export async function publishRows(stack: Stack, runId: string) {
  return stack.db
    .select({
      seq: slices.seq,
      repo: runRepos.fullName,
      headBranch: sliceRepos.headBranch,
      baseRef: sliceRepos.baseRef,
      publishState: sliceRepos.publishState,
      publishRetries: sliceRepos.publishRetries,
      publishFailingSince: sliceRepos.publishFailingSince,
      pushedSha: sliceRepos.pushedSha,
      prNumber: sliceRepos.prNumber,
      replacedBranch: sliceRepos.replacedBranch,
    })
    .from(sliceRepos)
    .innerJoin(slices, eq(slices.id, sliceRepos.sliceId))
    .innerJoin(runRepos, eq(runRepos.id, sliceRepos.runRepoId))
    .where(eq(slices.runId, runUuid(runId)))
    .orderBy(asc(slices.seq));
}

/** Waits until slice `seq`'s publish state (in its first repo) is one of `states`; returns its row. */
export async function waitForPublish(
  stack: Stack,
  runId: string,
  seq: number,
  states: string[],
  timeout = 3 * 60_000,
) {
  let row: Awaited<ReturnType<typeof publishRows>>[number] | undefined;
  await expect
    .poll(
      async () => {
        row = (await publishRows(stack, runId)).find((r) => r.seq === seq);
        return states.includes(row?.publishState ?? '');
      },
      { message: `slice ${seq} of run ${runId} publishes (${states.join(', ')})`, timeout },
    )
    .toBe(true);
  return row!;
}

/** The user's PRs on `repo` in the fake GitHub. */
export function prsBy(stack: Stack, user: E2EUser, repo = 'acme/api') {
  return stack.github.pullRequests(repo).filter((pr) => pr.createdBy === user.githubLogin);
}

/** The bare repo folder of `fullName` in the fake GitHub. */
const bareRepo = (stack: Stack, fullName: string) => join(stack.github.gitRoot, `${fullName}.git`);

/**
 * Deletes `branch` and every other ref that reaches its commit, then prunes the objects, so the
 * commit is gone from the repo (someone force-pushed it away and GitHub collected it).
 */
export async function deleteBranchCommit(stack: Stack, fullName: string, branch: string): Promise<string> {
  const cwd = bareRepo(stack, fullName);
  const git = (...args: string[]) => run('git', args, { cwd }).then((r) => r.stdout.trim());
  const sha = await git('rev-parse', `refs/heads/${branch}`);
  const refs = (await git('for-each-ref', '--contains', sha, '--format=%(refname)'))
    .split('\n')
    .filter(Boolean);
  for (const ref of refs) await git('update-ref', '-d', ref);
  await git('reflog', 'expire', '--expire=now', '--all');
  await git('gc', '--prune=now', '--quiet');
  await expect(git('cat-file', '-e', `${sha}^{commit}`)).rejects.toThrow();
  return sha;
}

/** Ends every GitHub fault a test may have left (each worker's stack is shared by its tests). */
export async function clearGitHubFaults(stack: Stack): Promise<void> {
  await failApi(stack, { status: 503, untilMs: 0 });
  for (const repo of SEEDED_REPOS) await restoreRepo(stack, repo);
}
