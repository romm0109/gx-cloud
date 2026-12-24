import { expectRunEnd, runRow, taskRows } from '../db.js';
import { expect, gate, test } from '../gate.js';
import { RunPage } from '../pages/index.js';
import { prd } from '../scenario.js';
import { onboard } from '../setup.js';
import {
  approvalQuestions,
  finishCodexSignIn,
  liveSliceSandboxSeqs,
  prdWithTestPlan,
  prNumberOf,
  relayedClaudeCalls,
  sandboxRows,
  slicePrLink,
  sliceSandboxes,
} from './a-helpers.js';

/** What the fake sign-in accepts on a Claude run, and shows on a Codex run (`apps/runner/src/phases/sign-in/fake.ts`). */
const FAKE_VALID_CODE = 'valid-code';
const FAKE_CODEX_USER_CODE = 'ABCD-1234';

gate();

test('A1 One-slice run with an API key', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Export to CSV', { tasks: 2 }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText('Export to CSV');
  await run.expectStatus('Done', { timeout: 4 * 60_000 });
  const link = await run.expectPrLink('acme/api');
  expect(await link.getAttribute('href')).toMatch(/\/acme\/api\/pull\/\d+$/);

  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
  const open = stack.github
    .pullRequests('acme/api')
    .filter((pr) => pr.createdBy === user.githubLogin && pr.state === 'open');
  expect(open).toHaveLength(1);
});

test('A2 Sliced run: 2 parallel root slices and a child', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Usage reports', {
      // The first task of each slice holds its slice open, so the two roots overlap.
      slowTask: { seq: 1, ms: 20_000 },
      slices: [
        { seq: 1, title: 'Report page', tasks: 2 },
        { seq: 2, title: 'Report API', tasks: 2 },
        { seq: 3, title: 'Report export', parent: 1, tasks: 1 },
      ],
    }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: true,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText('Usage reports');

  // Both roots build at once, each in its own sandbox, while the child has none yet.
  await expect
    .poll(
      async () => ({
        live: await liveSliceSandboxSeqs(stack, runId),
        child: (await sliceSandboxes(stack, runId)).filter((s) => s.seq === 3).length,
      }),
      { message: 'two live root slice sandboxes and none for the child', timeout: 3 * 60_000 },
    )
    .toEqual({ live: [1, 2], child: 0 });
  await run.expectSlice(1, 'Running');
  await run.expectSlice(3, 'Not started');

  await run.expectStatus('Done', { timeout: 4 * 60_000 });
  for (const seq of [1, 2, 3]) await run.expectSlice(seq, 'Passed');

  // Stacked PRs: the child's PR goes into its parent's branch, the roots' into the base branch.
  const prs = stack.github.pullRequests('acme/api').filter((pr) => pr.createdBy === user.githubLogin);
  const pr = async (seq: number) => {
    const number = await prNumberOf(await slicePrLink(run, seq, 'acme/api'));
    const found = prs.find((p) => p.number === number);
    expect(found, `slice ${seq}'s PR #${number} in fake GitHub`).toBeDefined();
    return found!;
  };
  const [root1, root2, child] = [await pr(1), await pr(2), await pr(3)];
  expect(root1.base).toBe('main');
  expect(root2.base).toBe('main');
  expect(child.base).toBe(root1.head);
  expect(new Set([root1.head, root2.head, child.head]).size).toBe(3);

  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
});

test('A3 Multi-repo run (2 repos)', async ({ page, stack, user }) => {
  const repos = ['acme/api', 'acme/web'];
  const runs = await onboard(page, stack, user, { repos });
  const runId = await runs.start({
    repos,
    // One slice with a task in each repo; the third test case is the repos' joint one.
    prd: prdWithTestPlan('Shared export', { tasks: 2 }, [
      'The API exports a report',
      'The web app shows the export button',
      'The web app downloads the API’s export',
    ]),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: true,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText('Shared export');
  await run.expectStatus('Done', { timeout: 4 * 60_000 });

  // One PR per repo for the run's one slice (the page shows a one-slice run's PRs in "Pull requests").
  for (const repo of repos) {
    const number = await prNumberOf(await run.expectPrLink(repo));
    const mine = stack.github.pullRequests(repo).filter((p) => p.createdBy === user.githubLogin);
    expect(mine.map((p) => p.number)).toEqual([number]);
    // Each PR's test plan lists the joint case as passed.
    expect(mine[0]!.body).toMatch(/\| TP-3 \| The web app downloads the API’s export \(joint\) \| Pass \|/);
  }

  // The joint test ran and passed.
  await expect
    .poll(async () => (await runRow(stack, runId)).testPlan?.cases.map((c) => [c.id, c.repo, c.verdict]))
    .toEqual([
      ['TP-1', 'acme/api', 'pass'],
      ['TP-2', 'acme/web', 'pass'],
      ['TP-3', 'joint', 'pass'],
    ]);

  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
});

test('A4 Claude subscription run', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user, { repos: ['acme/api'], claude: 'subscription' });
  const relayedBefore = relayedClaudeCalls(stack);
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Team invites', {
      slowTask: { seq: 1, ms: 10_000 },
      slices: [
        { seq: 1, title: 'Invite form', tasks: 1 },
        { seq: 2, title: 'Invite emails', tasks: 1 },
      ],
    }),
    provider: 'claude',
    accessMode: 'subscription',
    slicePrs: true,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText('Team invites');
  await run.expectStatus('Waiting for sign-in');
  expect(await run.signInLink()).toMatch(/^https:\/\/claude\.ai\/oauth\/authorize\?/);

  // A wrong code is rejected with the page's message; the run keeps waiting.
  await run.submitSignInCode('wrong-code');
  await expect(page.getByRole('alert')).toHaveText(
    'Claude didn’t accept that code. Open the new sign-in link and paste the new code.',
  );
  await run.expectStatus('Waiting for sign-in');

  // The right code signs in and the run goes on to build.
  await run.signInLink();
  await run.submitSignInCode(FAKE_VALID_CODE);
  await run.expectStatus('Running', { timeout: 3 * 60_000 });

  await run.expectStatus('Done', { timeout: 4 * 60_000 });
  for (const seq of [1, 2]) {
    await run.expectSlice(seq, 'Passed');
    await slicePrLink(run, seq, 'acme/api');
  }

  // The slices called Claude through the main sandbox's relay, which added the login.
  expect(relayedClaudeCalls(stack)).toBeGreaterThan(relayedBefore);
  expect((await sliceSandboxes(stack, runId)).map((s) => s.seq).sort()).toEqual([1, 2]);

  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
});

test('A5 Codex subscription run', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Audit log', {
      slices: [
        { seq: 1, title: 'Log writes', tasks: 1 },
        { seq: 2, title: 'Log page', parent: 1, tasks: 1 },
      ],
    }),
    provider: 'codex',
    accessMode: 'subscription',
    slicePrs: true,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText('Audit log');
  await run.expectStatus('Waiting for sign-in');
  await expect(page.getByRole('heading', { name: 'Sign in to Codex to start this run' })).toBeVisible();
  expect(await run.deviceCode()).toBe(FAKE_CODEX_USER_CODE);
  const link = await run.signInLink();
  expect(link).toMatch(/^https:\/\/auth\.openai\.com\/codex\/device\?/);

  // The user signs in on that page; the run notices by itself.
  finishCodexSignIn(stack, link);
  await run.expectStatus('Done', { timeout: 4 * 60_000 });
  for (const seq of [1, 2]) {
    await run.expectSlice(seq, 'Passed');
    await slicePrLink(run, seq, 'acme/api');
  }

  // Everything was built in the main sandbox.
  const jobs = (await sandboxRows(stack, runId)).map((s) => s.job);
  expect(jobs).toContain('main');
  expect(jobs).not.toContain('slice');

  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
});

test('A6 Task approval', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Dark mode', { tasks: 2 }),
    provider: 'claude',
    accessMode: 'api_key',
    taskApproval: true,
    slicePrs: false,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText('Dark mode');
  await run.expectStatus('Waiting for you', { timeout: 3 * 60_000 });
  await expect(page.getByText(/^The plan has 2 tasks across/)).toBeVisible();
  await expect.poll(async () => (await runRow(stack, runId)).status).toBe('waiting_for_you');

  // Feedback: the planner plans again with one more task, and asks for approval again.
  const feedback = 'Remember the choice per user';
  await run.sendTaskFeedback(feedback);
  await expect(page.getByText(/^The plan has 3 tasks across/)).toBeVisible({ timeout: 3 * 60_000 });
  await expect(page.getByRole('listitem').filter({ hasText: feedback })).toBeVisible();
  await run.expectStatus('Waiting for you');
  await expect
    .poll(async () => (await approvalQuestions(stack, runId)).map((q) => q.status))
    .toEqual(['answered', 'open']);

  await run.approveTasks();
  await run.expectStatus('Done', { timeout: 4 * 60_000 });
  await run.expectPrLink('acme/api');

  expect((await approvalQuestions(stack, runId)).map((q) => q.status)).toEqual(['answered', 'answered']);
  expect(await taskRows(stack, runId)).toHaveLength(3);
  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
});
