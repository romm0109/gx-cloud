import { expectRunEnd, sliceRows, taskRows } from '../db.js';
import { expect, gate, test } from '../gate.js';
import { RunPage } from '../pages/index.js';
import { prd } from '../scenario.js';
import { onboard } from '../setup.js';
import { prNumberOf, slicePrLink } from './a-helpers.js';
import { PARENT_CHANGE_MARKER, prsBy } from './gh-helpers.js';

gate();

test('G1 A task fails all 3 attempts', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const runId = await runs.start({
    repos: ['acme/api'],
    // Task 2 (slice 1's second) fails every attempt; slice 2 stacks on slice 1, slice 3 is its sibling.
    prd: prd('Invoice exports', {
      failTask: 2,
      slices: [
        { seq: 1, title: 'Invoice data', tasks: 2 },
        { seq: 2, title: 'Invoice download', parent: 1, tasks: 1 },
        { seq: 3, title: 'Invoice emails', tasks: 1 },
      ],
    }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: true,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText('Invoice exports');
  await run.expectStatus('Partly done', { timeout: 4 * 60_000 });
  await run.expectSlice(1, 'Failed');
  await run.expectSlice(2, 'Skipped');
  await run.expectSlice(3, 'Passed');

  // The failed slice's merged task is in a draft PR; the sibling's PR is ready; the child has none.
  const prs = prsBy(stack, 'acme/api', user.githubLogin);
  const failedNumber = await prNumberOf(await slicePrLink(run, 1, 'acme/api'));
  const siblingNumber = await prNumberOf(await slicePrLink(run, 3, 'acme/api'));
  expect(prs.find((p) => p.number === failedNumber)?.draft).toBe(true);
  expect(prs.find((p) => p.number === siblingNumber)?.draft).toBe(false);
  expect(prs).toHaveLength(2);
  await expect(
    run.prSection().getByText('Draft', { exact: true }),
  ).toBeVisible();
  await expect(
    run.slice(2).getByRole('link', { name: /pull request #/ }),
  ).toHaveCount(0);

  // The task used all 3 attempts and says why.
  const failed = (await taskRows(stack, runId)).find(
    (t) => t.state === 'not_done',
  );
  expect(failed).toMatchObject({ attempt: 3, failureCause: 'Fake failure' });
  await expect(run.slice(1)).toContainText('Fake failure');
  expect((await sliceRows(stack, runId)).map((s) => [s.seq, s.state])).toEqual([
    [1, 'failed'],
    [2, 'skipped'],
    [3, 'passed'],
  ]);

  await expectRunEnd(stack, runId, {
    status: 'partial',
    endReason: null,
    refunded: false,
  });
});

test('G2 The repo doesn’t install', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const command = 'npm ci --no-audit';
  const output =
    'npm ERR! code ETARGET\nnpm ERR! notarget No matching version found for left-pad@^9.9.9.';
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Login audit', { tasks: 2, setup: { fail: { command, output } } }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText('Login audit');
  await run.expectStatus('Failed', { timeout: 4 * 60_000 });

  // The failed card names the command, shows its output, and says nothing was charged.
  const message = page
    .getByRole('heading', { level: 3 })
    .filter({ hasText: "doesn't install or build here" });
  await expect(message).toContainText(`\`${command}\` failed`);
  await expect(message).toContainText("You weren't charged.");
  await expect(message).toContainText(
    'npm ERR! notarget No matching version found for left-pad@^9.9.9.',
  );
  await expect(
    page.getByText('Refunded', { exact: true }).first(),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Check the repo setup' }),
  ).toBeVisible();
  await expect(run.prSection()).toContainText('No PR: the run ended');

  // Nothing was planned or built.
  expect(await taskRows(stack, runId)).toHaveLength(0);
  expect(prsBy(stack, 'acme/api', user.githubLogin)).toHaveLength(0);
  await expectRunEnd(stack, runId, {
    status: 'failed',
    endReason: 'setup_failed',
    refunded: true,
  });
});

test('G4 A parent slice changed after its child started', async ({
  page,
  stack,
  user,
}) => {
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const runId = await runs.start({
    repos: ['acme/api'],
    // When the child's task (task 2) merges, slice 1's branch gets a commit that conflicts with it.
    // The fake engine adds that commit to the parent's branch inside the child's sandbox only
    // (`apps/runner/src/engine/fake-parent-change.ts`): this covers the child merging a changed
    // parent with the conflict resolver, not how a parent's change reaches the child's sandbox
    // (the parent's PR on GitHub never gets that commit).
    prd: prd('Saved searches', {
      parentChanged: { task: 2, parent: 1 },
      slices: [
        { seq: 1, title: 'Search storage', tasks: 1 },
        { seq: 2, title: 'Search list', parent: 1, tasks: 1 },
      ],
    }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: true,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText('Saved searches');
  await run.expectStatus('Done', { timeout: 4 * 60_000 });
  for (const seq of [1, 2]) await run.expectSlice(seq, 'Passed');

  // The child merged its parent's new commit (the conflict resolved on the child's side) and stacks on it.
  const prs = prsBy(stack, 'acme/api', user.githubLogin);
  const parentNumber = await prNumberOf(await slicePrLink(run, 1, 'acme/api'));
  const childNumber = await prNumberOf(await slicePrLink(run, 2, 'acme/api'));
  const parent = prs.find((p) => p.number === parentNumber)!;
  const child = prs.find((p) => p.number === childNumber)!;
  expect(child.base).toBe(parent.head);
  const childFiles = await stack.github.listFiles('acme/api', child.head);
  expect(childFiles).toContain(PARENT_CHANGE_MARKER);
  const [childTask] = (await taskRows(stack, runId)).filter((t) => t.seq === 2);
  expect(childTask?.state).toBe('merged');
  const contents = await Promise.all(
    childFiles
      .filter((f) => f.startsWith('gx-fake/') && f !== PARENT_CHANGE_MARKER)
      .map((f) => stack.github.readFile('acme/api', child.head, f)),
  );
  // Every task file on the child's branch kept a task's own text, not the parent's conflicting one.
  for (const text of contents)
    expect(text).not.toContain('Changed by slice 1 after its child started');
  expect(contents.some((t) => t?.startsWith('# '))).toBe(true);

  await expectRunEnd(stack, runId, {
    status: 'done',
    endReason: null,
    refunded: false,
  });
});

test('G5 Tests already fail before the run starts', async ({
  page,
  stack,
  user,
}) => {
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const baseline = [
    'auth.spec.ts > logs in with SSO',
    'billing.spec.ts > renews',
  ];
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Usage alerts', { tasks: 2, baselineFailingTests: baseline }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText('Usage alerts');
  await run.expectStatus('Done', { timeout: 4 * 60_000 });
  const link = await run.expectPrLink('acme/api');

  // The page lists them as already failing; no task failed for them.
  await page.getByRole('button', { name: /Already failing tests · 2/ }).click();
  const list = page.getByRole('list', {
    name: 'Already failing tests in acme/api',
  });
  for (const name of baseline)
    await expect(list.getByText(name, { exact: true })).toBeVisible();
  const tasks = await taskRows(stack, runId);
  expect(tasks.map((t) => [t.state, t.attempt, t.failureCause])).toEqual(
    tasks.map(() => ['merged', 1, null]),
  );

  // The PR says they failed before the run.
  const number = await prNumberOf(link);
  const pr = prsBy(stack, 'acme/api', user.githubLogin).find(
    (p) => p.number === number,
  );
  expect(pr?.body).toContain(
    `2 tests already failed before the run: ${baseline.join(', ')}`,
  );

  await expectRunEnd(stack, runId, {
    status: 'done',
    endReason: null,
    refunded: false,
  });
});
