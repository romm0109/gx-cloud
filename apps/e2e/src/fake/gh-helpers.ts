import { users } from '@graph-execution-cloud/db';
import { expect, type Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { runRow, taskRows } from '../db.js';
import { failAi, type AiFailure } from '../faults.js';
import type { Stack } from '../stack.js';

/** Helpers of groups G (failing work) and H (the AI provider's limits). */

const MIN = 60_000;
/** The runner hears of a moved clock through its long poll, which the server holds a while. */
export const LONG_POLL_SLACK = 90_000;

/** The file the fake engine's `parentChanged` adds on the parent's branch (`apps/runner/src/engine/fake-parent-change.ts`). */
export const PARENT_CHANGE_MARKER = 'gx-fake/parent-changed.md';

/** Waits until one of the run's tasks is running (the run is building). */
export async function waitForRunningTask(
  stack: Stack,
  runId: string,
): Promise<void> {
  await expect
    .poll(
      async () =>
        (await taskRows(stack, runId)).some((t) => t.state === 'running'),
      {
        message: 'a running task',
        timeout: 4 * MIN,
      },
    )
    .toBe(true);
}

/**
 * Turns the fake Anthropic API's failure on, from the stack's clock (`GET /_gx/clock`):
 * `forMs` from now, and with `resetInMs` the reset headers that far ahead.
 */
export async function failAnthropicFor(
  stack: Stack,
  opts: {
    status: AiFailure['status'];
    forMs: number;
    resetInMs?: number;
    message?: string;
  },
): Promise<{ now: number; untilMs: number; resetAt?: number }> {
  const now = (await stack.syncClock()).getTime();
  const untilMs = now + opts.forMs;
  const resetAt =
    opts.resetInMs === undefined ? undefined : now + opts.resetInMs;
  await failAi(stack, 'anthropic', {
    status: opts.status,
    untilMs,
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(opts.message ? { message: opts.message } : {}),
  });
  return { now, untilMs, ...(resetAt !== undefined ? { resetAt } : {}) };
}

/** The fake Anthropic API answers again. */
export async function clearAnthropicFailure(stack: Stack): Promise<void> {
  await failAi(stack, 'anthropic', { status: 529, untilMs: 0 });
}

/** The run's AI-wait and compute columns. */
export async function aiWaitState(stack: Stack, runId: string) {
  const row = await runRow(stack, runId);
  return {
    waiting: row.waitingForAiSince !== null,
    counting: row.computeCountingSince !== null,
    usedMs: row.computeUsedMs,
    resetsAt: row.aiResetsAt,
  };
}

/** Waits until the run waits for the AI provider (`waiting_for_ai_since` set). */
export async function waitForAiWait(
  stack: Stack,
  runId: string,
): Promise<void> {
  await expect
    .poll(async () => (await aiWaitState(stack, runId)).waiting, {
      message: 'the run waits for the AI provider',
      timeout: 3 * MIN,
    })
    .toBe(true);
}

/** Waits until the run no longer waits for the AI provider. */
export async function waitForAiResumed(
  stack: Stack,
  runId: string,
): Promise<void> {
  await expect
    .poll(async () => (await aiWaitState(stack, runId)).waiting, {
      message: 'the run stops waiting for the AI provider',
      timeout: LONG_POLL_SLACK + MIN,
    })
    .toBe(false);
}

/** Every task of the run is on its first attempt. */
export async function expectNoAttemptUsed(
  stack: Stack,
  runId: string,
): Promise<void> {
  const tasks = await taskRows(stack, runId);
  expect(tasks.length).toBeGreaterThan(0);
  expect(tasks.map((t) => t.attempt)).toEqual(tasks.map(() => 1));
}

/** The seq of a task whose failure cause (kept while the run waits) contains `text`. */
export async function taskWaitingOn(
  stack: Stack,
  runId: string,
  text: string,
): Promise<number> {
  let seq: number | undefined;
  await expect
    .poll(
      async () => {
        const task = (await taskRows(stack, runId)).find(
          (t) => t.state === 'not_started' && t.failureCause?.includes(text),
        );
        seq = task?.seq;
        return seq !== undefined;
      },
      { message: `a task whose failure cause has "${text}"`, timeout: 2 * MIN },
    )
    .toBe(true);
  return seq!;
}

/** Task `seq`'s panel shows "Waiting for the AI provider: <cause>" with `text` in it; back to the run after. */
export async function expectTaskWaitingCause(
  page: Page,
  runId: string,
  seq: number,
  text: string,
): Promise<void> {
  await page.goto(`/runs/${runId}/tasks/${seq}`);
  const cause = page
    .locator('.task-failure')
    .filter({ hasText: 'Waiting for the AI provider: ' });
  await expect(cause).toContainText(text);
  await page.goto(`/runs/${runId}`);
}

/** The time as the run page shows it (`formatResetTime`, the browser's locale): "3:04 PM". */
export function browserTime(page: Page, epochMs: number): Promise<string> {
  return page.evaluate(
    (ms) =>
      new Date(ms).toLocaleTimeString(undefined, {
        hour: 'numeric',
        minute: '2-digit',
      }),
    epochMs,
  );
}

/** The time as the end message shows it (`formatResetAt`: en-GB, 24 h, the user's zone or UTC). */
export async function endMessageTime(
  stack: Stack,
  email: string,
  epochMs: number,
): Promise<string> {
  const [row] = await stack.db
    .select({ tz: users.timezone })
    .from(users)
    .where(eq(users.email, email));
  let timeZone = 'UTC';
  try {
    if (row?.tz) {
      new Intl.DateTimeFormat('en-GB', { timeZone: row.tz });
      timeZone = row.tz;
    }
  } catch {
    /* unknown zone: UTC */
  }
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone,
  }).format(new Date(epochMs));
}

/** The PRs fake GitHub got from this user in `repo`. */
export function prsBy(stack: Stack, repo: string, login: string) {
  return stack.github.pullRequests(repo).filter((pr) => pr.createdBy === login);
}
