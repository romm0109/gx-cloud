import type { Locator, Page } from '@playwright/test';
import { expectRunEnd, runRow, taskRows, userIdOf } from '../db.js';
import { advanceClock, failAi, failApi } from '../faults.js';
import { expect, gate, newUser, test, type E2EUser } from '../gate.js';
import { OnboardingPage, RunPage, type NewRunPage } from '../pages/index.js';
import { prd } from '../scenario.js';
import { onboard, VALID_OPENAI_KEY } from '../setup.js';
import type { Stack } from '../stack.js';
import {
  addSlowSetupRepo,
  branchOf,
  cancelRuns,
  expectPr,
  expectResume,
  HOUR,
  MIN,
  questionRows,
  runCount,
  startHeldRuns,
  useHours,
  waitForMerged,
  waitForOpenQuestion,
  waitForStatus,
} from './d-helpers.js';

gate();

const CANCELLED = 'You cancelled this run.';
const REFUNDED = "Refunded: this run doesn't count toward today's limit.";
const NO_PRS = /No PR: the run ended|No pull requests were opened\./;

/** The cancelled run's page: its status, end message, refund line and Resume, as expected. */
async function expectCancelledPage(
  run: RunPage,
  page: Page,
  want: { message: string; refunded: boolean; resume: boolean; prs: boolean },
): Promise<void> {
  await run.expectStatus('Cancelled');
  await run.expectEndMessage(want.message);
  if (want.refunded) await expect(page.getByText(REFUNDED)).toBeVisible();
  else await expect(page.getByText(REFUNDED)).toHaveCount(0);
  await expectResume(run, want.resume);
  const links = run.prSection().getByRole('link', { name: /pull request #\d+$/ });
  if (want.prs) await expect(links.first()).toBeVisible();
  else {
    // No PR was opened: the card says why ("No PR: the run ended") or that there is none.
    await expect(run.prSection()).toContainText(NO_PRS);
    await expect(links).toHaveCount(0);
  }
}

/** A sliced run: slice 1 (task 1) and slice 2 (tasks 2 and 3), both roots; task 3 takes `slowMs`. */
const twoSlices = (title: string, slowMs: number) =>
  prd(title, {
    slices: [
      { seq: 1, tasks: 1 },
      { seq: 2, tasks: 2 },
    ],
    slowTask: { seq: 3, ms: slowMs },
  });

/**
 * Starts the sliced run, waits until slice 1 passed and task 2 (slice 2) merged while task 3 is
 * still building, and cancels it from the run page: slice 1's PR is ready, slice 2's a draft.
 */
async function cancelWhileBuilding(
  page: Page,
  stack: Stack,
  runs: NewRunPage,
  title: string,
  slowMs: number,
): Promise<{ runId: string; run: RunPage }> {
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: twoSlices(title, slowMs),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: true,
  });
  const run = new RunPage(page);
  await run.goto(runId);
  await run.expectStatus('Running', { timeout: 3 * MIN });
  await run.expectSlice(1, 'Passed', { timeout: 3 * MIN });
  await waitForMerged(stack, runId, 2);
  expect((await taskRows(stack, runId)).find((t) => t.seq === 3)?.state).not.toBe('merged');
  await run.cancel();
  return { runId, run };
}

// ── D1: cancel in each phase ─────────────────────────────────

test('D1 Cancel while signing in', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user, { claude: 'subscription' });
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Cancel while signing in', { tasks: 1 }),
    provider: 'claude',
    accessMode: 'subscription',
    slicePrs: false,
  });
  const run = new RunPage(page);
  await run.goto(runId);
  await run.expectStatus('Waiting for sign-in');
  await run.signInLink();
  expect((await runRow(stack, runId)).status).toBe('signing_in');

  await run.cancel();
  // Nothing merged: ended at once and refunded; no saved work, so no Resume.
  await expectCancelledPage(run, page, { message: CANCELLED, refunded: true, resume: false, prs: false });
  await expectRunEnd(stack, runId, { status: 'cancelled', endReason: 'user_cancelled', refunded: true });
  expect(stack.github.pullRequests('acme/api').filter((p) => p.head === branchOf(runId))).toHaveLength(0);
});

test('D1 Cancel while setting up', async ({ page, stack, user }) => {
  // The setup runs the repo's build, which takes 2 minutes: the run stays in `setting_up`.
  const repo = await addSlowSetupRepo(stack, user, 120);
  const runs = await onboard(page, stack, user, { repos: [repo] });
  const runId = await runs.start({
    repos: [repo],
    prd: prd('Cancel while setting up', { tasks: 1 }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
  });
  const run = new RunPage(page);
  await run.goto(runId);
  await run.expectStatus('Setting up');
  await waitForStatus(stack, runId, 'setting_up');

  await run.cancel();
  await expectCancelledPage(run, page, { message: CANCELLED, refunded: true, resume: false, prs: false });
  await expectRunEnd(stack, runId, { status: 'cancelled', endReason: 'user_cancelled', refunded: true });
  expect(stack.github.pullRequests(repo)).toHaveLength(0);
});

test('D1 Cancel while planning', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user);
  await new OnboardingPage(page).saveOpenAiKey(VALID_OPENAI_KEY);
  // A Codex API-key run's planner calls OpenAI first: while it answers 503, the run plans on.
  await failAi(stack, 'openai', { status: 503, untilMs: stack.now() + HOUR });
  try {
    const runId = await runs.start({
      repos: ['acme/api'],
      prd: prd('Cancel while planning', { tasks: 1 }),
      provider: 'codex',
      accessMode: 'api_key',
      slicePrs: false,
    });
    const run = new RunPage(page);
    await run.goto(runId);
    await waitForStatus(stack, runId, 'planning');
    await run.expectStatus('Waiting for the AI provider');
    expect((await runRow(stack, runId)).status).toBe('planning');

    await run.cancel();
    // Nothing merged: refunded. The setup's checkpoint is saved work, so Resume is offered.
    await expectCancelledPage(run, page, { message: CANCELLED, refunded: true, resume: true, prs: false });
    await expectRunEnd(stack, runId, { status: 'cancelled', endReason: 'user_cancelled', refunded: true });
    expect(await taskRows(stack, runId)).toHaveLength(0);
  } finally {
    await failAi(stack, 'openai', { status: 503, untilMs: 0 });
  }
});

test('D1 Cancel while waiting for an answer', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user);
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Cancel while waiting', {
      tasks: 1,
      clarify: [{ prompt: 'Which format first?', options: ['CSV', 'JSON'] }],
    }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
  });
  const run = new RunPage(page);
  await run.goto(runId);
  await waitForOpenQuestion(stack, runId);
  // The planner's question pauses the run until it's answered.
  await run.expectStatus('Needs your input');
  await expect(page.getByText('Paused, waiting for you').first()).toBeVisible();

  await run.cancel();
  // Nothing merged: refunded. The setup's checkpoint is saved work, so the run can be resumed.
  await expectCancelledPage(run, page, { message: CANCELLED, refunded: true, resume: true, prs: false });
  await expectRunEnd(stack, runId, { status: 'cancelled', endReason: 'user_cancelled', refunded: true });
  expect((await questionRows(stack, runId)).map((q) => q.status)).toEqual(['withdrawn']);
});

test('D1 Cancel while building', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user);
  const { runId, run } = await cancelWhileBuilding(page, stack, runs, 'Cancel while building', 10 * MIN);

  // Building stops; slice 1 is published ready, slice 2's merged task as a draft.
  await expectCancelledPage(run, page, { message: CANCELLED, refunded: false, resume: true, prs: true });
  await expectPr(stack, run, { repo: 'acme/api', slice: 1, state: 'Ready for review' });
  await expectPr(stack, run, { repo: 'acme/api', slice: 2, state: 'Draft' });
  await expectRunEnd(stack, runId, { status: 'cancelled', endReason: 'user_cancelled', refunded: false });
  const t3 = (await taskRows(stack, runId)).find((t) => t.seq === 3);
  expect(t3?.state).not.toBe('merged');
});

test('D1 Cancel while opening PRs', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user);
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Cancel while opening PRs', { tasks: 2, slowTask: { seq: 2, ms: 10_000 } }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
  });
  const run = new RunPage(page);
  await run.goto(runId);
  await waitForMerged(stack, runId, 1);
  // GitHub's API answers 503 from now on: opening the PR fails and is retried later.
  await failApi(stack, { status: 503, untilMs: stack.now() + HOUR });
  try {
    await waitForStatus(stack, runId, 'opening_prs');
    await run.expectStatus('Opening PRs');
    // There's nothing left to cancel on the page; the user's coding agent can still ask.
    await expect(page.getByRole('button', { name: 'Cancel run' })).toHaveCount(0);
    const { error } = await runs.tool('cancel_run', { runId });
    expect(error).toBeUndefined();
    await expect.poll(async () => (await runRow(stack, runId)).cancelRequestedAt).not.toBeNull();
    expect((await runRow(stack, runId)).status).toBe('opening_prs');
  } finally {
    await failApi(stack, { status: 503, untilMs: 0 });
  }
  // The retry is due a minute later on the test clock: the PR opens, then the run ends cancelled.
  await advanceClock(stack, 2 * MIN);

  await expectCancelledPage(run, page, { message: CANCELLED, refunded: false, resume: true, prs: true });
  await expectPr(stack, run, { repo: 'acme/api', state: 'Ready for review' });
  await expectRunEnd(stack, runId, { status: 'cancelled', endReason: 'user_cancelled', refunded: false });
});

// ── D2: resume ───────────────────────────────────────────────

test('D2 Resume a cancelled run', async ({ page, stack, user }) => {
  test.setTimeout(10 * MIN);
  const runs = await onboard(page, stack, user);
  const { runId, run } = await cancelWhileBuilding(page, stack, runs, 'Resume me', 45_000);
  await expectCancelledPage(run, page, { message: CANCELLED, refunded: false, resume: true, prs: true });
  const draft = await expectPr(stack, run, { repo: 'acme/api', slice: 2, state: 'Draft' });
  const ready = await expectPr(stack, run, { repo: 'acme/api', slice: 1, state: 'Ready for review' });

  await run.resume();
  // The same run goes on from its checkpoint: slice 2 is reopened, slice 1 stays passed.
  await expect.poll(async () => (await runRow(stack, runId)).status).not.toBe('cancelled');
  await run.expectSlice(1, 'Passed');
  await run.expectStatus('Done', { timeout: 5 * MIN });
  await run.expectSlice(2, 'Passed');
  // Slice 2's draft PR is made ready in place; slice 1's is the same PR.
  expect(await expectPr(stack, run, { repo: 'acme/api', slice: 2, state: 'Ready for review' })).toBe(draft);
  expect(await expectPr(stack, run, { repo: 'acme/api', slice: 1, state: 'Ready for review' })).toBe(ready);
  await expect(page.getByRole('button', { name: 'Resume run' })).toHaveCount(0);

  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
  const tasks = await taskRows(stack, runId);
  expect(tasks.map((t) => t.state)).toEqual(['merged', 'merged', 'merged']);
  expect(stack.github.pullRequests('acme/api').filter((p) => p.head.startsWith(branchOf(runId)))).toHaveLength(2);
});

// ── D2b: resume refused at the limits ────────────────────────

/** A run cancelled while waiting for an answer: refunded, with saved work (Resume offered). */
async function cancelledWithSavedWork(
  page: Page,
  stack: Stack,
  user: E2EUser,
): Promise<{ runs: NewRunPage; runId: string; run: RunPage; userId: string }> {
  const runs = await onboard(page, stack, user);
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Resume later', {
      tasks: 1,
      clarify: [{ prompt: 'Which format first?', options: ['CSV', 'JSON'] }],
    }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
  });
  const run = new RunPage(page);
  await run.goto(runId);
  await waitForOpenQuestion(stack, runId);
  await run.cancel();
  await expectCancelledPage(run, page, { message: CANCELLED, refunded: true, resume: true, prs: false });
  return { runs, runId, run, userId: await userIdOf(stack, user.email) };
}

/** Clicks Resume run and expects it refused with `message`: the run stays cancelled. */
async function expectResumeRefused(page: Page, stack: Stack, runId: string, message: string | RegExp) {
  await page.getByRole('button', { name: 'Resume run' }).click();
  await expect(page.getByText(message)).toBeVisible();
  const run = new RunPage(page);
  await run.expectStatus('Cancelled');
  await expect(page.getByRole('button', { name: 'Resume run' })).toBeVisible();
  await expectRunEnd(stack, runId, { status: 'cancelled', endReason: 'user_cancelled', refunded: true });
}

test('D2b Resume at the active-run limit', async ({ page, stack, user }) => {
  const { runs, runId } = await cancelledWithSavedWork(page, stack, user);
  const held = await startHeldRuns(stack, runs, 3);
  try {
    await expectResumeRefused(
      page,
      stack,
      runId,
      "You have 3 active runs, the Free plan's limit. Cancel one or wait for one to end before starting another.",
    );
  } finally {
    await cancelRuns(stack, runs, held);
  }
});

test('D2b Resume with no hours left', async ({ page, stack, user }) => {
  const { runId, userId } = await cancelledWithSavedWork(page, stack, user);
  await useHours(stack, userId, runId, 8 * HOUR);
  await page.reload();
  await page.getByRole('button', { name: 'Resume run' }).click();
  await expect(page.getByText(/You've used today's 8 h of working hours on the Free plan\. They reset at 00:00 UTC/)).toBeVisible();
  await new RunPage(page).expectStatus('Cancelled');
  await expectRunEnd(stack, runId, { status: 'cancelled', endReason: 'user_cancelled', refunded: true });
});

test('D2b Resume with 2 h or less left', async ({ page, stack, user }) => {
  const { runId, userId } = await cancelledWithSavedWork(page, stack, user);
  await useHours(stack, userId, runId, 6.5 * HOUR);
  await page.reload();
  await page.getByRole('button', { name: 'Resume run' }).click();
  const alert = page.getByRole('alert').filter({ hasText: 'of working time left today' });
  await expect(alert).toContainText('This run may not finish before it runs out and would end Partly done.');
  await expect(alert.getByRole('button', { name: 'Resume anyway' })).toBeVisible();
  await new RunPage(page).expectStatus('Cancelled');
  await expectRunEnd(stack, runId, { status: 'cancelled', endReason: 'user_cancelled', refunded: true });
});

// ── D4, D5: nobody answers ───────────────────────────────────

test('D4 A question is never answered', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user);
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Unanswered question', {
      tasks: 1,
      clarify: [{ prompt: 'Which export format?', options: ['Keep CSV', 'Switch to JSON'] }],
    }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
  });
  const run = new RunPage(page);
  await run.goto(runId);
  const q = await waitForOpenQuestion(stack, runId);
  await run.expectStatus('Needs your input');
  await expect(page.getByRole('link', { name: 'Answer the question' })).toBeVisible();

  // Free: 3 h to answer. The window closes and the recommended option (the first) is applied.
  await advanceClock(stack, q.expiresAt.getTime() - stack.now() + MIN);
  await expect.poll(async () => (await questionRows(stack, runId))[0]?.status).toBe('expired');

  await run.expectStatus('Done', { timeout: 4 * MIN });
  await expect(page.getByRole('link', { name: 'Answer the question' })).toHaveCount(0);
  await expectPr(stack, run, { repo: 'acme/api', state: 'Ready for review' });
  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
  const [task] = await taskRows(stack, runId);
  expect(task?.spec).toContain('Keep CSV');
});

test('D5 An approval is never answered', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user);
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Unapproved plan', { tasks: 2 }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
    taskApproval: true,
  });
  const run = new RunPage(page);
  await run.goto(runId);
  const q = await waitForOpenQuestion(stack, runId);
  expect(q.kind).toBe('approval');
  await run.expectStatus('Waiting for you');
  await expect(page.getByRole('button', { name: 'Approve plan' })).toBeVisible();

  await advanceClock(stack, q.expiresAt.getTime() - stack.now() + MIN);

  await expectCancelledPage(run, page, {
    message: "The plan wasn't approved in time. You weren't charged.",
    refunded: true,
    resume: false,
    prs: false,
  });
  await expectRunEnd(stack, runId, { status: 'cancelled', endReason: 'approval_expired', refunded: true });
  expect((await questionRows(stack, runId)).map((r) => r.status)).toEqual(['expired']);
});

// ── D7: start refused at the limits ──────────────────────────
// Runs start from a coding agent (MCP `start_run`); the dashboard has no start form, so the
// refusal's message itself reaches the user only as the MCP error, which these tests check. The
// hours cases also check the hours meter on the run page.

const ANOTHER = {
  repos: ['acme/api'],
  prd: prd('One more run', { tasks: 1 }),
  provider: 'claude' as const,
  accessMode: 'api_key' as const,
  slicePrs: false,
};

test('D7 Start at the active-run limit', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user);
  const userId = await userIdOf(stack, user.email);
  const held = await startHeldRuns(stack, runs, 3);
  try {
    const before = await runCount(stack, userId);
    const outcome = await runs.tryStart(ANOTHER);
    expect(outcome.runId).toBeUndefined();
    expect(outcome.error?.code).toBe('active_run_limit');
    runs.expectLimitMessage("You have 3 active runs, the Free plan's limit.");
    expect(await runCount(stack, userId)).toBe(before);
    // The held runs are untouched.
    const run = new RunPage(page);
    await run.goto(held[0]!);
    await run.expectStatus('Needs your input');
  } finally {
    await cancelRuns(stack, runs, held);
  }
  for (const id of held)
    await expectRunEnd(stack, id, { status: 'cancelled', endReason: 'user_cancelled', refunded: true });
});

for (const c of [
  {
    name: 'with no hours',
    usedMs: 8 * HOUR,
    code: 'no_hours',
    message: /You've used today's 8 h of working hours on the Free plan\. They reset at 00:00 UTC/,
    meter: (m: Locator) => expect(m).toHaveAttribute('aria-valuetext', 'No hours left today'),
  },
  {
    name: 'with 2 h or less left',
    usedMs: 6.5 * HOUR,
    code: 'low_hours',
    message: /of working time left today\. This run may not finish before it runs out and would end Partly done\./,
    // 1 h 30 min left (a little less if the meter ticks meanwhile).
    meter: (m: Locator) => expect(m).toHaveAttribute('aria-valuetext', /^1 h (2\d|30) min of 8 h left$/),
  },
])
  test(`D7 Start ${c.name}`, async ({ page, stack, user }) => {
    const runs = await onboard(page, stack, user);
    const userId = await userIdOf(stack, user.email);
    const [held] = await startHeldRuns(stack, runs, 1);
    try {
      await useHours(stack, userId, held!, c.usedMs);
      const before = await runCount(stack, userId);
      const outcome = await runs.tryStart(ANOTHER);
      expect(outcome.runId).toBeUndefined();
      expect(outcome.error?.code).toBe(c.code);
      runs.expectLimitMessage(c.message);
      expect(await runCount(stack, userId)).toBe(before);
      const run = new RunPage(page);
      await run.goto(held!);
      await run.expectStatus('Needs your input');
      // The page shows the same limit: the account's hours left today.
      await c.meter(page.getByRole('meter', { name: 'Working hours left today' }).first());
    } finally {
      await cancelRuns(stack, runs, [held!]);
    }
    await expectRunEnd(stack, held!, { status: 'cancelled', endReason: 'user_cancelled', refunded: true });
  });

// ── D8: two runs on one repo ─────────────────────────────────

/** Both runs end `done` with their own branch and one PR each, on `acme/api`. */
async function expectSeparateRuns(stack: Stack, pages: Array<{ page: Page; runId: string }>) {
  const heads: string[] = [];
  for (const { page, runId } of pages) {
    const run = new RunPage(page);
    await run.goto(runId);
    await run.expectStatus('Done', { timeout: 4 * MIN });
    await expectPr(stack, run, { repo: 'acme/api', state: 'Ready for review' });
    await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
    const prs = stack.github.pullRequests('acme/api').filter((p) => p.head.startsWith(branchOf(runId)));
    expect(prs).toHaveLength(1);
    heads.push(prs[0]!.head);
  }
  expect(new Set(heads).size).toBe(2);
}

test('D8 Two runs on the same repo by one user', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user);
  const first = await runs.start({ ...ANOTHER, prd: prd('First on api', { tasks: 2 }) });
  const second = await runs.start({ ...ANOTHER, prd: prd('Second on api', { tasks: 2 }) });
  // Both are active at the same time.
  const statuses = await Promise.all([first, second].map(async (id) => (await runRow(stack, id)).status));
  expect(statuses.every((s) => !['done', 'partial', 'cancelled', 'failed'].includes(s))).toBe(true);
  await expectSeparateRuns(stack, [
    { page, runId: first },
    { page, runId: second },
  ]);
});

test('D8 Two runs on the same repo by two users', async ({ page, stack, user, browser }) => {
  const runsA = await onboard(page, stack, user);
  const other = newUser(stack);
  const context = await browser.newContext({ baseURL: stack.baseURL });
  try {
    const pageB = await context.newPage();
    const runsB = await onboard(pageB, stack, other);
    const [a, b] = await Promise.all([
      runsA.start({ ...ANOTHER, prd: prd('Alice on api', { tasks: 2 }) }),
      runsB.start({ ...ANOTHER, prd: prd('Bob on api', { tasks: 2 }) }),
    ]);
    await expectSeparateRuns(stack, [
      { page, runId: a },
      { page: pageB, runId: b },
    ]);
    const authors = [a, b].map(
      (id) => stack.github.pullRequests('acme/api').find((p) => p.head.startsWith(branchOf(id)))?.createdBy,
    );
    expect(authors).toEqual([user.githubLogin, other.githubLogin]);
  } finally {
    await context.close();
  }
});

// ── D9: leave and come back ──────────────────────────────────

test('D9 Close the page mid-run and open it again later', async ({ page, stack, user, context }) => {
  const runs = await onboard(page, stack, user);
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Come back later', { tasks: 2, slowTask: { seq: 2, ms: 15_000 } }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
  });
  const run = new RunPage(page);
  await run.goto(runId);
  await run.expectStatus('Running', { timeout: 3 * MIN });
  await page.close();

  // The run moves on while nobody watches.
  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });

  const again = await context.newPage();
  const back = new RunPage(again);
  await back.goto(runId);
  await expect(back.title()).toHaveText('Come back later');
  await back.expectStatus('Done');
  await expectPr(stack, back, { repo: 'acme/api', state: 'Ready for review' });
  // The history: every step of the run is in its Activity.
  const activity = again.getByRole('region', { name: 'Activity' });
  const more = activity.getByRole('button', { name: /^Show (last|all) \d+$/ });
  while ((await more.count()) > 0) await more.first().click();
  await expect.poll(() => activity.getByRole('listitem').count()).toBeGreaterThan(2);
});
