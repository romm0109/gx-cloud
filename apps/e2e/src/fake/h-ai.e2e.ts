import { expectRunEnd, runRow } from '../db.js';
import { advanceClock } from '../faults.js';
import type { Page } from '@playwright/test';
import { expect, gate, test, type E2EUser } from '../gate.js';
import { RunPage } from '../pages/index.js';
import { prd } from '../scenario.js';
import { onboard } from '../setup.js';
import type { Stack } from '../stack.js';
import { slicePrLink } from './a-helpers.js';
import {
  aiWaitState,
  browserTime,
  clearAnthropicFailure,
  endMessageTime,
  expectNoAttemptUsed,
  expectTaskWaitingCause,
  failAnthropicFor,
  LONG_POLL_SLACK,
  taskWaitingOn,
  waitForAiResumed,
  waitForAiWait,
  waitForRunningTask,
} from './gh-helpers.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
/** What the fake engine's tasks do on an API-key run: task 1 holds the run in building, then 2 and 3 call the AI. */
const BUILDING = { tasks: 3, slowTask: { seq: 1, ms: 15_000 } };
const NOT_ANSWERING =
  "The AI provider isn't answering. The run continues when it does.";
const PROVIDER_MESSAGE = 'Overloaded: the e2e provider is busy';

gate();

test('H3 The AI returns 529 for 10 min: the run waits, then finishes with no attempt used', async ({
  page,
  stack,
  user,
}) => {
  test.setTimeout(8 * MIN);
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Webhook retries', BUILDING),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
  });
  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText('Webhook retries');

  await waitForRunningTask(stack, runId);
  await failAnthropicFor(stack, {
    status: 529,
    forMs: 10 * MIN,
    message: PROVIDER_MESSAGE,
  });

  // The run waits: the label, the line, and compute stopped.
  await waitForAiWait(stack, runId);
  await run.expectStatus('Waiting for the AI provider');
  await expect(page.getByText(NOT_ANSWERING)).toBeVisible();
  const waiting = await aiWaitState(stack, runId);
  expect(waiting.counting).toBe(false);
  expect(waiting.resetsAt).toBeNull();

  // The task that met the provider shows its message as the reason it waits.
  const seq = await taskWaitingOn(stack, runId, PROVIDER_MESSAGE);
  await expectTaskWaitingCause(page, runId, seq, PROVIDER_MESSAGE);
  await expectNoAttemptUsed(stack, runId);
  expect((await aiWaitState(stack, runId)).usedMs).toBe(waiting.usedMs);

  // Ten minutes later the provider answers again; the wait didn't count.
  await advanceClock(stack, 10 * MIN);
  expect((await aiWaitState(stack, runId)).usedMs).toBe(waiting.usedMs);
  await clearAnthropicFailure(stack);
  await waitForAiResumed(stack, runId);
  await expect(page.getByText(NOT_ANSWERING)).toBeHidden();

  await run.expectStatus('Done', { timeout: 4 * MIN });
  await run.expectPrLink('acme/api');
  await expectNoAttemptUsed(stack, runId);
  await expectRunEnd(stack, runId, {
    status: 'done',
    endReason: null,
    refunded: false,
  });
  const row = await runRow(stack, runId);
  expect(row.computeUsedMs).toBeLessThan(10 * MIN);
  expect(row.waitingForAiSince).toBeNull();
});

test('H3 The AI returns 429 for over 1 h: the run stops, publishes its work and can resume', async ({
  page,
  stack,
  user,
}) => {
  test.setTimeout(10 * MIN);
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Webhook signing', BUILDING),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
  });
  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText('Webhook signing');

  await waitForRunningTask(stack, runId);
  await failAnthropicFor(stack, { status: 429, forMs: 3 * HOUR });
  await waitForAiWait(stack, runId);
  await run.expectStatus('Waiting for the AI provider');
  await expect(page.getByText(NOT_ANSWERING)).toBeVisible();

  // An hour without an answer: the run stops, with its merged work in a PR.
  await advanceClock(stack, HOUR + MIN);
  await run.expectStatus('Cancelled', { timeout: LONG_POLL_SLACK + 2 * MIN });
  await run.expectEndMessage(
    "The AI provider couldn't be reached for an hour, so the run stopped. Finished work is in the pull requests. You can resume the run within 7 days.",
  );
  await run.expectPrLink('acme/api', { timeout: 2 * MIN });
  await expect(page.getByRole('button', { name: 'Resume run' })).toBeVisible();
  await expectRunEnd(stack, runId, {
    status: 'cancelled',
    endReason: 'ai_unavailable',
    refunded: false,
  });
  await expectNoAttemptUsed(stack, runId);

  // The provider is back: Resume builds the rest (no confirm, no reset time).
  await clearAnthropicFailure(stack);
  await run.resume();
  await run.expectStatus('Done', { timeout: 4 * MIN });
  await run.expectPrLink('acme/api');
  await expectRunEnd(stack, runId, {
    status: 'done',
    endReason: null,
    refunded: false,
  });
});

/** Signs in (the fake's valid code) and waits until a slice task runs. */
async function startSubscriptionRun(
  page: Page,
  stack: Stack,
  user: E2EUser,
  title: string,
): Promise<{ runId: string; run: RunPage }> {
  const runs = await onboard(page, stack, user, {
    repos: ['acme/api'],
    claude: 'subscription',
  });
  const runId = await runs.start({
    repos: ['acme/api'],
    // The slices call Claude through the main sandbox's relay; slice 1's first task holds it in building.
    prd: prd(title, {
      slowTask: { seq: 1, ms: 15_000 },
      slices: [
        { seq: 1, title: `${title}: data`, tasks: 2 },
        { seq: 2, title: `${title}: page`, parent: 1, tasks: 1 },
      ],
    }),
    provider: 'claude',
    accessMode: 'subscription',
    slicePrs: true,
  });
  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText(title);
  await run.signInLink();
  await run.submitSignInCode('valid-code');
  await waitForRunningTask(stack, runId);
  return { runId, run };
}

test('H4 Claude usage resets in 2 h: the run waits for the reset, then finishes', async ({
  page,
  stack,
  user,
}) => {
  test.setTimeout(10 * MIN);
  const { runId, run } = await startSubscriptionRun(
    page,
    stack,
    user,
    'Team roles',
  );
  const { resetAt } = await failAnthropicFor(stack, {
    status: 429,
    forMs: 2 * HOUR,
    resetInMs: 2 * HOUR,
  });

  await waitForAiWait(stack, runId);
  await run.expectStatus('Waiting for the AI provider');
  const line = page.getByText(
    /^Your AI usage resets at .+\. The run continues by itself\.$/,
  );
  await expect(line).toBeVisible();
  await expect(line).toContainText(await browserTime(page, resetAt!));
  await expect
    .poll(async () => (await aiWaitState(stack, runId)).resetsAt?.getTime())
    .toBe(Math.ceil(resetAt! / 1000) * 1000);
  const waiting = await aiWaitState(stack, runId);
  expect(waiting.counting).toBe(false);

  // Past the reset the usage is back, and the run goes on by itself.
  await advanceClock(stack, 2 * HOUR + 2 * MIN);
  await clearAnthropicFailure(stack);
  await waitForAiResumed(stack, runId);
  await run.expectStatus('Done', { timeout: 4 * MIN });
  for (const seq of [1, 2]) {
    await run.expectSlice(seq, 'Passed');
    await slicePrLink(run, seq, 'acme/api');
  }
  await expectNoAttemptUsed(stack, runId);
  await expectRunEnd(stack, runId, {
    status: 'done',
    endReason: null,
    refunded: false,
  });
  expect((await runRow(stack, runId)).computeUsedMs).toBeLessThan(2 * HOUR);
});

test('H4 Claude usage resets in 3 days: the run stops at once and offers Resume', async ({
  page,
  stack,
  user,
}) => {
  test.setTimeout(8 * MIN);
  const { runId, run } = await startSubscriptionRun(
    page,
    stack,
    user,
    'Team billing',
  );
  const { resetAt } = await failAnthropicFor(stack, {
    status: 429,
    forMs: 3 * 24 * HOUR,
    resetInMs: 3 * 24 * HOUR,
  });

  // No clock moves: the reset is too far away to wait for.
  await run.expectStatus('Cancelled', { timeout: LONG_POLL_SLACK + 2 * MIN });
  await expectRunEnd(stack, runId, {
    status: 'cancelled',
    endReason: 'ai_unavailable',
    refunded: false,
  });
  const time = await endMessageTime(stack, user.email, resetAt!);
  await run.expectEndMessage(
    new RegExp(
      `^The AI provider's usage limit was reached, and it resets at ${time}(?: on [^.]+)?\\. Finished work is in the pull requests\\. Resume the run after that, within 7 days\\.$`,
    ),
  );
  await expectNoAttemptUsed(stack, runId);

  // Resume asks first: the usage resets later.
  await page.getByRole('button', { name: 'Resume run' }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText(
    new RegExp(
      `^Your usage resets at .*${await browserTime(page, resetAt!)}\\. Resuming before that will wait again\\.`,
    ),
  );
  await expect(
    confirm.getByRole('button', { name: 'Resume anyway' }),
  ).toBeVisible();
  await confirm.getByRole('button', { name: 'Not now' }).click();
  await expect(confirm).toBeHidden();
  await expect(page.getByRole('button', { name: 'Resume run' })).toBeVisible();
  await expectRunEnd(stack, runId, {
    status: 'cancelled',
    endReason: 'ai_unavailable',
    refunded: false,
  });
});
