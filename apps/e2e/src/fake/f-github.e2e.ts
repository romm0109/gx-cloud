import type { Page } from '@playwright/test';
import { expectRunEnd, runRow } from '../db.js';
import {
  advanceClock,
  deleteRepo,
  failApi,
  pushCommit,
  removePushAccess,
  restoreRepo,
  revokeTokens,
  runWatchdog,
} from '../faults.js';
import { expect, gate, test } from '../gate.js';
import type { RunPage } from '../pages/index.js';
import { prd } from '../scenario.js';
import type { Stack } from '../stack.js';
import {
  DAY,
  HOUR,
  clearGitHubFaults,
  deleteBranchCommit,
  notificationsOfKind,
  prsBy,
  publishRows,
  startRun,
  waitForCounting,
  waitForPublish,
  waitForStatus,
} from './ef-helpers.js';

gate();

// Every fault is undone after each test: the worker's stack (and its fake GitHub) is shared.
test.afterEach(async ({ stack }) => {
  await clearGitHubFaults(stack);
});

const REPO = 'acme/api';
const HOLD_TEXT =
  "GitHub access was revoked, so the pull requests can't be opened. Reconnect GitHub, and they'll open by themselves.";
const RECONNECT_TEXT = 'Reconnect GitHub to get your pull requests';
const RETRYING_TEXT = 'GitHub is having trouble, retrying';
const MIN = 60_000;

/** One task that builds long enough for a fault to land while it does. */
const building = (title: string) => prd(title, { tasks: 1, slowTask: { seq: 1, ms: 15_000 } });

const githubBanner = (page: Page) => page.getByRole('region', { name: 'GitHub access' });

/** Starts the run and waits until it builds (counts working hours). */
async function startBuilding(page: Page, stack: Stack, user: Parameters<typeof startRun>[2], title: string) {
  const started = await startRun(page, stack, user, { repos: [REPO], prd: building(title) });
  await waitForCounting(stack, started.runId);
  return started;
}

/** Checks the run ended `done` with one open PR on `REPO`, shown on the page. */
async function expectDoneWithPr(stack: Stack, run: RunPage, runId: string, user: Parameters<typeof prsBy>[1]) {
  await run.expectStatus('Done', { timeout: 3 * MIN });
  await run.expectPrLink(REPO);
  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
  expect(prsBy(stack, user).filter((pr) => pr.state === 'open')).toHaveLength(1);
}

/**
 * Moves the test clock through `publish_slice`'s retry waits (1, 2, 4 … 30 min), one watchdog
 * round each (it runs the due retries), until the slice's publish leaves `retrying`.
 */
/** The publish retry wait after `n` failures (`publishRetryWaitMs` in slice-publish.ts): 1, 2, 4 … 30 min. */
const retryWaitMs = (n: number) => Math.min(30, 2 ** Math.max(0, n - 1)) * MIN;

async function driveRetries(stack: Stack, runId: string, opts: { maxRetries: number }): Promise<string | null> {
  for (let i = 0; i < opts.maxRetries; i++) {
    const row = (await publishRows(stack, runId))[0]!;
    if (row.publishState !== 'retrying') return row.publishState;
    const wait = retryWaitMs(row.publishRetries);
    await advanceClock(stack, wait + MIN);
    await runWatchdog(stack);
    await expect
      .poll(
        async () => {
          const now = (await publishRows(stack, runId))[0]!;
          return now.publishState !== 'retrying' || now.publishRetries > row.publishRetries;
        },
        { message: `retry ${row.publishRetries + 1} of run ${runId}`, timeout: 2 * MIN },
      )
      .toBe(true);
  }
  return (await publishRows(stack, runId))[0]!.publishState;
}

test('F1 GitHub access revoked mid-run, then reconnected', async ({ page, stack, user }) => {
  const { runId, run } = await startBuilding(page, stack, user, 'Revoked then reconnected');
  await revokeTokens(stack);

  await run.expectStatus('Waiting for GitHub', { timeout: 3 * MIN });
  await expect(githubBanner(page)).toContainText(HOLD_TEXT);
  const held = await runRow(stack, runId);
  expect(held).toMatchObject({ status: 'waiting_for_github', githubHoldReason: 'github_revoked' });
  expect(prsBy(stack, user)).toHaveLength(0);

  // The page's Reconnect GitHub leads to Settings, whose Reconnect signs in again.
  stack.github.nextAuthorizeAs(user.githubLogin);
  await githubBanner(page).getByRole('link', { name: 'Reconnect GitHub' }).click();
  await expect(page).toHaveURL(/\/settings/);
  await page.getByRole('link', { name: 'Reconnect', exact: true }).click();
  await expect(page.getByText(`Connected as ${user.githubLogin}`)).toBeVisible();
  await expect(page.getByText('GitHub access was revoked.')).toBeHidden();

  await run.goto(runId);
  await expectDoneWithPr(stack, run, runId, user);
  await expect(githubBanner(page)).toBeHidden();
});

test('F2 Access revoked and never reconnected', async ({ page, stack, user }) => {
  test.setTimeout(8 * MIN);
  const { runId, run } = await startBuilding(page, stack, user, 'Revoked for good');
  await revokeTokens(stack);
  await run.expectStatus('Waiting for GitHub', { timeout: 3 * MIN });
  await expect(githubBanner(page)).toContainText(HOLD_TEXT);
  expect(await notificationsOfKind(stack, user, 'github_needed')).toHaveLength(1);

  const { id } = await runRow(stack, runId);
  const reminderDays = async () =>
    (await notificationsOfKind(stack, user, 'reminder'))
      .map((n) => /^github_needed:.+:d(\d)$/.exec(n.dedupeKey)?.[1])
      .filter(Boolean)
      .map(Number);

  // A day at a time: reminders on days 1, 3 and 6, nothing on the other days.
  for (let day = 1; day <= 6; day++) {
    await advanceClock(stack, DAY);
    const expected = [1, 3, 6].filter((d) => d <= day);
    await expect
      .poll(reminderDays, { message: `reminders by day ${day}`, timeout: MIN })
      .toEqual(expected);
    if (![1, 3, 6].includes(day)) {
      // A day without a reminder: one more round of the deadline checks sends none.
      await runWatchdog(stack);
      expect(await reminderDays()).toEqual(expected);
    }
    expect((await runRow(stack, runId)).status).toBe('waiting_for_github');
  }
  for (const n of await notificationsOfKind(stack, user, 'reminder')) {
    expect(n.text).toBe(RECONNECT_TEXT);
    expect(n.runId).toBe(id);
  }

  // Day 7: the hold ends.
  await advanceClock(stack, DAY);
  await run.goto(runId);
  await run.expectStatus('Partly done', { timeout: 2 * MIN });
  await run.expectEndMessage("GitHub access wasn't reconnected within 7 days.");
  await expectRunEnd(stack, runId, { status: 'partial', endReason: 'github_revoked', refunded: true });
  expect(prsBy(stack, user)).toHaveLength(0);

  // The reminders are on the Notifications page.
  await page.goto('/notifications');
  await expect(page.getByText(RECONNECT_TEXT)).toHaveCount(4);
});

test.describe('F3 GitHub returns 5xx while opening PRs', () => {
  test('F3 GitHub returns 5xx while opening PRs for 1 h', async ({ page, stack, user }) => {
    test.setTimeout(8 * MIN);
    const { runId, run } = await startBuilding(page, stack, user, 'GitHub down for an hour');
    const downSince = stack.now();
    await failApi(stack, { status: 503, untilMs: downSince + HOUR });

    await waitForPublish(stack, runId, 1, ['retrying']);
    await run.expectStatus('Opening PRs');
    await expect(page.getByRole('status', { name: 'GitHub status' })).toHaveText(RETRYING_TEXT);

    expect(await driveRetries(stack, runId, { maxRetries: 10 })).toBe('published');
    expect(stack.now() - downSince).toBeGreaterThanOrEqual(HOUR);
    await expectDoneWithPr(stack, run, runId, user);
    await expect(page.getByRole('status', { name: 'GitHub status' })).toBeHidden();
  });

  test('F3 GitHub returns 5xx while opening PRs endlessly', async ({ page, stack, user }) => {
    test.setTimeout(8 * MIN);
    const { runId, run } = await startBuilding(page, stack, user, 'GitHub down for good');
    const downSince = stack.now();
    await failApi(stack, { status: 503, untilMs: downSince + 30 * DAY });

    await waitForPublish(stack, runId, 1, ['retrying']);
    await run.expectStatus('Opening PRs');
    await expect(page.getByRole('status', { name: 'GitHub status' })).toHaveText(RETRYING_TEXT);

    expect(await driveRetries(stack, runId, { maxRetries: 20 })).toBe('failed');
    // It gave up at the last retry before 6 h of failures on the test clock: by 6 h from the first
    // failure (plus the minute `driveRetries` adds to each wait), and only once the next retry's
    // wait would pass 6 h. A give-up threshold below 6 h fails the second check.
    const gaveUp = (await publishRows(stack, runId))[0]!;
    const since = gaveUp.publishFailingSince!.getTime();
    expect(since).toBeGreaterThanOrEqual(downSince);
    const failingFor = stack.now() - since;
    expect(failingFor).toBeLessThanOrEqual(6 * HOUR + 2 * MIN);
    expect(failingFor + retryWaitMs(gaveUp.publishRetries)).toBeGreaterThan(6 * HOUR);

    await run.expectStatus('Failed', { timeout: 2 * MIN });
    await run.expectEndMessage(/this was our fault/);
    await run.expectEndMessage(/GitHub kept failing for 6 hours while opening the pull requests\./);
    await expectRunEnd(stack, runId, { status: 'failed', endReason: 'internal_error', refunded: true });
    expect(prsBy(stack, user)).toHaveLength(0);
  });
});

test('F4 Someone pushes to the gx branch', async ({ page, stack, user }) => {
  const { runId, run } = await startBuilding(page, stack, user, 'Someone pushes');
  // The API is down: the branch is pushed (git), the PR can't open (REST) and is retried.
  await failApi(stack, { status: 503, untilMs: stack.now() + HOUR });
  const row = await waitForPublish(stack, runId, 1, ['retrying']);
  const branch = row.headBranch;
  expect(await stack.github.branchSha(REPO, branch)).toBe(row.pushedSha);

  const foreign = await pushCommit(stack, { repo: REPO, branch, message: 'A teammate’s fix' });
  await failApi(stack, { status: 503, untilMs: 0 });
  await advanceClock(stack, 2 * MIN);
  await runWatchdog(stack);

  await expectDoneWithPr(stack, run, runId, user);
  // Never force-pushed: the foreign commit is still the branch's head.
  expect(await stack.github.branchSha(REPO, branch)).toBe(foreign);
  const [published] = await publishRows(stack, runId);
  expect(published).toMatchObject({ headBranch: `${branch}-2`, replacedBranch: branch });
  const [pr] = prsBy(stack, user);
  expect(pr!.head).toBe(`${branch}-2`);
  expect(pr!.body).toContain(
    `The branch \`${branch}\` was changed by someone else, so this is a separate pull request.`,
  );
  const link = await run.expectPrLink(REPO);
  expect(await link.getAttribute('href')).toBe(pr!.htmlUrl);
});

test('F5 A parent slice’s commit was deleted', async ({ page, stack, user }) => {
  const { runId, run } = await startRun(page, stack, user, {
    repos: [REPO],
    prd: prd('Parent commit deleted', {
      slices: [
        { seq: 1, title: 'Parent', tasks: 1 },
        { seq: 2, title: 'Child', parent: 1, tasks: 1 },
      ],
      // The child builds while its parent is published, and its commit then deleted.
      slowTask: { seq: 2, ms: 20_000 },
    }),
    slicePrs: true,
  });
  const parent = await waitForPublish(stack, runId, 1, ['published']);
  expect((await publishRows(stack, runId)).find((r) => r.seq === 2)?.publishState ?? null).not.toBe(
    'published',
  );
  await deleteBranchCommit(stack, REPO, parent.headBranch);

  await run.expectStatus('Done', { timeout: 3 * MIN });
  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
  const child = (await publishRows(stack, runId)).find((r) => r.seq === 2)!;
  expect(child).toMatchObject({ publishState: 'published', baseRef: 'main' });
  const childPr = prsBy(stack, user).find((pr) => pr.head === child.headBranch)!;
  expect(childPr.base).toBe('main');
  expect(prsBy(stack, user)).toHaveLength(2);
  expect((await run.prLinks()).length).toBeGreaterThanOrEqual(2);
});

test.describe('F6 The repo is deleted, or push access removed, mid-run', () => {
  for (const [name, title, lose] of [
    ['deleted', 'The repo is deleted mid-run', deleteRepo],
    ['push access removed', 'Push access is removed mid-run', removePushAccess],
  ] as const) {
    test(`F6 ${title}`, async ({ page, stack, user }) => {
      const { runId, run } = await startBuilding(page, stack, user, `Repo ${name}`);
      await lose(stack, REPO);

      await run.expectStatus('Waiting for GitHub', { timeout: 3 * MIN });
      await expect(githubBanner(page)).toContainText(`We lost access to ${REPO}.`);
      await expect(githubBanner(page)).toContainText('Restore access within 7 days to get your PRs.');
      expect(await runRow(stack, runId)).toMatchObject({
        status: 'waiting_for_github',
        githubHoldReason: 'repo_access_lost',
        githubHoldRepo: REPO,
      });

      // Try again while the access is still lost: the page says so, and the run keeps waiting.
      await run.tryAgainGitHub();
      await expect(githubBanner(page).getByRole('alert')).toContainText(`We lost access to ${REPO}.`);
      expect((await runRow(stack, runId)).status).toBe('waiting_for_github');

      await restoreRepo(stack, REPO);
      await run.tryAgainGitHub();
      await expectDoneWithPr(stack, run, runId, user);
      await waitForStatus(stack, runId, ['done']);
    });
  }
});
