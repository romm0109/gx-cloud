import { randomBytes } from 'node:crypto';
import { questions, runs, tasks, usageDays } from '@graph-execution-cloud/db';
import { and, asc, count, eq } from 'drizzle-orm';
import { runRow, runUuid } from '../db.js';
import type { E2EUser } from '../gate.js';
import { expect } from '../gate.js';
import type { NewRunPage, RunPage, StartRunOptions } from '../pages/index.js';
import { prd } from '../scenario.js';
import type { Stack } from '../stack.js';

/** Helpers of group D (cancel, resume, limits, what the user does). */

export const MIN = 60_000;
export const HOUR = 60 * MIN;

type RunStatus = (typeof runs.$inferSelect)['status'];

/** Waits until the run's row is in `status` (any of them, for a list). */
export async function waitForStatus(
  stack: Stack,
  runId: string,
  status: RunStatus | RunStatus[],
  opts: { timeout?: number } = {},
): Promise<void> {
  const want = Array.isArray(status) ? status : [status];
  await expect
    .poll(async () => (await runRow(stack, runId)).status, {
      message: `run ${runId} reaches ${want.join(' or ')}`,
      timeout: opts.timeout ?? 3 * MIN,
      intervals: [100, 200, 500],
    })
    .toMatch(new RegExp(`^(${want.join('|')})$`));
}

/** Waits until task `seq` of the run is merged. */
export async function waitForMerged(
  stack: Stack,
  runId: string,
  seq: number,
  opts: { timeout?: number } = {},
): Promise<void> {
  await expect
    .poll(
      async () => {
        const [row] = await stack.db
          .select({ state: tasks.state })
          .from(tasks)
          .where(and(eq(tasks.runId, runUuid(runId)), eq(tasks.seq, seq)));
        return row?.state ?? null;
      },
      { message: `task ${seq} of ${runId} merges`, timeout: opts.timeout ?? 3 * MIN },
    )
    .toBe('merged');
}

/** The day `usage_days` counts in now, on the server's (test) clock. */
async function today(stack: Stack): Promise<string> {
  return (await stack.syncClock()).toISOString().slice(0, 10);
}

/**
 * Records `ms` of working time today for the user's run (as `apps/server/test/usage.ts` does),
 * counting toward the day's limit: the run's row of today is set to `ms` and isn't refunded.
 */
export async function useHours(stack: Stack, userId: string, runId: string, ms: number): Promise<void> {
  const day = await today(stack);
  await stack.db
    .insert(usageDays)
    .values({ userId, runId: runUuid(runId), day, ms })
    .onConflictDoUpdate({
      target: [usageDays.runId, usageDays.day],
      set: { ms, refundedAt: null, refundReason: null },
    });
}

/** How many runs the user has (a refused start creates none). */
export async function runCount(stack: Stack, userId: string): Promise<number> {
  const [row] = await stack.db.select({ n: count() }).from(runs).where(eq(runs.userId, userId));
  return row?.n ?? 0;
}

/** The run's questions, oldest first. */
export function questionRows(stack: Stack, runId: string) {
  return stack.db
    .select()
    .from(questions)
    .where(eq(questions.runId, runUuid(runId)))
    .orderBy(asc(questions.createdAt));
}

/** Waits for the run's open question and returns it. */
export async function waitForOpenQuestion(stack: Stack, runId: string) {
  let open: Awaited<ReturnType<typeof questionRows>>[number] | undefined;
  await expect
    .poll(
      async () => {
        open = (await questionRows(stack, runId)).find((q) => q.status === 'open');
        return Boolean(open);
      },
      { message: `an open question on ${runId}`, timeout: 3 * MIN },
    )
    .toBe(true);
  return open!;
}

/**
 * A run that stays active: the planner asks a question first, so it waits for the user
 * (paused, "Needs your input") until the question is answered or the run cancelled.
 */
export const HELD = (title: string): string =>
  prd(title, { tasks: 1, clarify: [{ prompt: 'Which format first?', options: ['CSV', 'JSON'] }] });

/** Starts `n` runs that stay active (`HELD`) and waits until each asks its question. */
export async function startHeldRuns(
  stack: Stack,
  starter: NewRunPage,
  n: number,
  opts: Partial<StartRunOptions> = {},
): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 1; i <= n; i++)
    ids.push(
      await starter.start({
        repos: ['acme/api'],
        prd: HELD(`Held run ${i}`),
        provider: 'claude',
        accessMode: 'api_key',
        slicePrs: false,
        ...opts,
      }),
    );
  for (const id of ids) await waitForOpenQuestion(stack, id);
  return ids;
}

/** Cancels runs as the user's coding agent does (MCP `cancel_run`), and waits until they ended. */
export async function cancelRuns(stack: Stack, starter: NewRunPage, ids: string[]): Promise<void> {
  for (const runId of ids) {
    const { error } = await starter.tool('cancel_run', { runId });
    if (error) throw new Error(`cancel_run ${runId}: ${error.code} ${error.message}`);
  }
  for (const id of ids) await waitForStatus(stack, id, 'cancelled');
}

/**
 * A repo whose `build` script takes `seconds` (the setup runs it): a run on it stays in
 * `setting_up` that long. The user gets push access; returns its full name.
 */
export async function addSlowSetupRepo(stack: Stack, user: E2EUser, seconds: number): Promise<string> {
  const name = `slow-${randomBytes(4).toString('hex')}`;
  await stack.github.addRepo({
    owner: 'acme',
    name,
    access: {},
    files: {
      'README.md': `# ${name}\n\nIts build takes ${seconds} s.\n`,
      'package.json': `${JSON.stringify(
        {
          name,
          version: '0.0.1',
          private: true,
          scripts: { build: `sleep ${seconds}`, lint: 'echo ok', test: 'echo ok' },
        },
        null,
        2,
      )}\n`,
      'src/index.js': `export const name = ${JSON.stringify(name)};\n`,
    },
  });
  const fullName = `acme/${name}`;
  stack.github.setAccess(fullName, user.githubLogin, 'push');
  return fullName;
}

export type PrState = 'Draft' | 'Ready for review';

/**
 * The run page's PR of `repo` (and slice `slice` on a sliced run) reads `state`; checks the same
 * on the fake GitHub. Returns its number.
 */
export async function expectPr(
  stack: Stack,
  run: RunPage,
  pr: { repo: string; slice?: number; state: PrState },
  opts: { timeout?: number } = {},
): Promise<number> {
  let row = run.prSection().getByRole('listitem').filter({
    has: run.prSection().page().getByRole('link', { name: new RegExp(`^${pr.repo} pull request #\\d+$`) }),
  });
  if (pr.slice !== undefined) row = row.filter({ hasText: `· slice ${pr.slice}` });
  await expect(row.getByText(pr.state, { exact: true })).toBeVisible(opts);
  const label = await row.getByRole('link').first().getAttribute('aria-label');
  const number = Number(/#(\d+)$/.exec(label ?? '')?.[1]);
  const onGitHub = stack.github.pullRequests(pr.repo).find((p) => p.number === number);
  expect(onGitHub, `${pr.repo} #${number} on GitHub`).toBeDefined();
  expect(onGitHub!.draft, `${pr.repo} #${number} is a draft`).toBe(pr.state === 'Draft');
  return number;
}

/** The run's head branch on GitHub (`gx/run_…`). */
export const branchOf = (runId: string) => `gx/${runId}`;

/** The run's row checked to be resumable or not, as the page shows it. */
export async function expectResume(run: RunPage, offered: boolean): Promise<void> {
  const button = run.title().page().getByRole('button', { name: 'Resume run' });
  if (offered) await expect(button).toBeVisible();
  else await expect(button).toHaveCount(0);
}
