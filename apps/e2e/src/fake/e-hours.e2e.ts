import { expectRunEnd, runRow } from '../db.js';
import { runWatchdog } from '../faults.js';
import { expect, gate, test } from '../gate.js';
import { prd } from '../scenario.js';
import {
  FREE_DAILY_MS,
  notificationsOfKind,
  prsBy,
  startRun,
  useHours,
  waitForCounting,
  waitForMergedTasks,
  waitForStatus,
} from './ef-helpers.js';

gate();

const OUT_OF_HOURS_TITLE = 'Partly done · out of hours for today';
const OUT_OF_HOURS_DETAIL = "Today's working hours ran out. Finished work is in the pull requests.";

test('E1 Hours run out while building', async ({ page, stack, user }) => {
  // Three chained tasks; the third takes long enough to run out of hours while it builds.
  const { runId, run } = await startRun(page, stack, user, {
    repos: ['acme/api'],
    prd: prd('Hours run out', { tasks: 3, chain: true, slowTask: { seq: 3, ms: 4 * 60_000 } }),
  });
  await run.expectStatus('Running', { timeout: 2 * 60_000 });
  await waitForMergedTasks(stack, runId, 2);
  await waitForCounting(stack, runId);

  // The whole day's hours are used: the compute check stops the run.
  await useHours(stack, runId, FREE_DAILY_MS);

  await run.expectStatus('Partly done', { timeout: 2 * 60_000 });
  await run.expectEndMessage(OUT_OF_HOURS_TITLE);
  await run.expectEndMessage(OUT_OF_HOURS_DETAIL);
  // The merged work is published.
  await run.expectPrLink('acme/api');
  const prs = prsBy(stack, user);
  expect(prs).toHaveLength(1);
  expect(prs[0]!.state).toBe('open');

  // Charged: hours that ran out aren't refunded.
  await expectRunEnd(stack, runId, { status: 'partial', endReason: 'compute_limit', refunded: false });
});

test.describe('E2 Hours run out while the run is waiting or planning', () => {
  test('E2 Hours run out while the run is waiting', async ({ page, stack, user }) => {
    const { runId, run } = await startRun(page, stack, user, {
      repos: ['acme/api'],
      prd: prd('Out of hours while waiting', { tasks: 2 }),
      taskApproval: true,
    });
    await run.expectStatus('Waiting for you', { timeout: 2 * 60_000 });
    expect((await runRow(stack, runId)).computeCountingSince).toBeNull();

    // The hours run out while the plan waits for approval; approving starts the building.
    await useHours(stack, runId, FREE_DAILY_MS);
    await run.approveTasks();

    await run.expectStatus('Partly done', { timeout: 2 * 60_000 });
    await run.expectEndMessage(OUT_OF_HOURS_TITLE);
    await run.expectEndMessage(OUT_OF_HOURS_DETAIL);
    // Nothing was built, so nothing is charged: a `partial` run with no merged task is refunded.
    // The spec row says "the same end as E1" (charged); E1 merged a task first. See the README's
    // "Where a test differs from its spec row".
    await expectRunEnd(stack, runId, { status: 'partial', endReason: 'compute_limit', refunded: true });
    expect((await runRow(stack, runId)).computeUsedMs).toBe(0);
  });

  test('E2 Hours run out while the run is planning', async ({ page, stack, user }) => {
    const { runId, run } = await startRun(page, stack, user, {
      repos: ['acme/api'],
      prd: prd('Out of hours while planning', { tasks: 2 }),
    });
    // Before it builds (starting, setting up or planning), the day's hours are used up.
    await waitForStatus(stack, runId, ['starting', 'setting_up', 'planning']);
    await useHours(stack, runId, FREE_DAILY_MS);

    await run.expectStatus('Partly done', { timeout: 3 * 60_000 });
    await run.expectEndMessage(OUT_OF_HOURS_TITLE);
    await run.expectEndMessage(OUT_OF_HOURS_DETAIL);
    await expectRunEnd(stack, runId, { status: 'partial', endReason: 'compute_limit', refunded: true });
    expect((await runRow(stack, runId)).computeUsedMs).toBe(0);
  });
});

test('E3 80% of the hours used', async ({ page, stack, user }) => {
  test.setTimeout(8 * 60_000);
  // 80% of 8 h is 6 h 24 min: 6.5 h is past it, and far from the end of the day's hours.
  const pastWarning = 6.5 * 3_600_000;
  const scenario = { tasks: 1, slowTask: { seq: 1, ms: 30_000 } };

  // The first run crosses 80% while it builds.
  const { runId: first, run, start } = await startRun(page, stack, user, {
    repos: ['acme/api'],
    prd: prd('First run past 80%', scenario),
  });
  await waitForCounting(stack, first);
  await useHours(stack, first, pastWarning);
  await runWatchdog(stack);
  await expect
    .poll(async () => (await notificationsOfKind(stack, user, 'compute_80')).length, {
      message: 'the compute_80 notification',
    })
    .toBe(1);
  await run.expectStatus('Done', { timeout: 3 * 60_000 });
  await expectRunEnd(stack, first, { status: 'done', endReason: null, refunded: false });

  // A second run builds the same day, past 80% from its first minute: no second warning.
  const second = await start({
    repos: ['acme/api'],
    prd: prd('Second run past 80%', scenario),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
    // Less than 2 h is left today: start_run asks first.
    acceptLowHours: true,
  });
  await run.goto(second);
  await waitForCounting(stack, second);
  await runWatchdog(stack);
  await run.expectStatus('Done', { timeout: 3 * 60_000 });
  await expectRunEnd(stack, second, { status: 'done', endReason: null, refunded: false });
  await runWatchdog(stack);

  const warnings = await notificationsOfKind(stack, user, 'compute_80');
  expect(warnings).toHaveLength(1);
  expect(warnings[0]!.text).toMatch(/^You've used 6 h \d+ min of today's 8 h\./);

  // The dashboard lists it once.
  await page.goto('/notifications');
  await expect(page.getByText(/You've used 6 h \d+ min of today's 8 h\./)).toHaveCount(1);
});
