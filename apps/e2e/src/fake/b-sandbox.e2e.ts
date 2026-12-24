import type { Page } from '@playwright/test';
import { expectRunEnd, runRow, sliceRows, taskRows } from '../db.js';
import { hangSandbox } from '../faults.js';
import { expect, gate, test, type E2EUser } from '../gate.js';
import { RunPage } from '../pages/index.js';
import { prd } from '../scenario.js';
import { onboard } from '../setup.js';
import type { Stack } from '../stack.js';
import {
  advanceQuietly,
  bundlesSaved,
  crashAndFind,
  finishCodexSignIn,
  killAndFind,
  leaveBootGrace,
  newestSandbox,
  runStatuses,
  runWatchdog,
  sandboxesOf,
  sliceTasks,
  untilLive,
  untilMergedAndSaved,
  untilRunStatus,
} from './b-helpers.js';

gate();

/** Slice 1's PR on `acme/api`, opened by this user, with its branch head. */
async function slicePr(stack: Stack, login: string, headSuffix: string) {
  const pr = stack.github
    .pullRequests('acme/api')
    .find((p) => p.createdBy === login && p.head.endsWith(headSuffix));
  if (!pr) return null;
  return { ...pr, sha: await stack.github.branchSha('acme/api', pr.head) };
}

test('B1 Slice 1 passed, the slice 2 sandbox is killed mid-build', async ({ page, stack, user }) => {
  await leaveBootGrace(stack);
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Saved filters', {
      slices: [
        { seq: 1, tasks: 1, title: 'Filter model' },
        { seq: 2, tasks: 2, title: 'Filter page' },
      ],
      // Slice 2's second task (task 3) builds long enough to be stopped mid-build.
      slowTask: { seq: 3, ms: 30_000 },
    }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: true,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText('Saved filters');

  // Slice 1 passed and its PR is open; slice 2 has task 2 merged and saved, task 3 building.
  await run.expectSlice(1, 'Passed', { timeout: 90_000 });
  let before: Awaited<ReturnType<typeof slicePr>> = null;
  await expect
    .poll(async () => (before = await slicePr(stack, user.githubLogin, '-s1'))?.sha ?? null, {
      message: "slice 1's PR is open",
      timeout: 90_000,
    })
    .not.toBeNull();
  const kept = (await untilMergedAndSaved(stack, runId, 2, 1)).find((t) => t.state === 'merged')!;
  await untilLive(stack, runId, { job: 'slice', sliceSeq: 2 }, 1);
  await run.expectSlice(2, 'Running');

  await killAndFind(stack, runId, { job: 'slice', sliceSeq: 2 });
  await run.expectSlice(2, 'Recovering');
  await run.expectActivity('Recovering slice 2');
  await run.expectStatus('Running');

  await run.expectStatus('Done', { timeout: 3 * 60_000 });
  await run.expectSlice(2, 'Passed');
  await run.expectPrLink('acme/api');

  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
  // Slice 2 restarted from its checkpoint in a second sandbox: task 2 wasn't built again.
  const boxes = await sandboxesOf(stack, runId, { job: 'slice', sliceSeq: 2 });
  expect(boxes.map((b) => b.generation)).toEqual([1, 2]);
  const after = await sliceTasks(stack, runId, 2);
  const again = after.find((t) => t.id === kept.id)!;
  expect(again.attempt).toBe(kept.attempt);
  expect(again.startedAt?.getTime()).toBe(kept.startedAt?.getTime());
  expect(after.every((t) => t.state === 'merged')).toBe(true);
  expect((await sliceRows(stack, runId)).map((s) => s.state)).toEqual(['passed', 'passed']);
  // Slice 1's PR is the same, at the same head.
  const now = await slicePr(stack, user.githubLogin, '-s1');
  expect(now?.number).toBe(before!.number);
  expect(now?.sha).toBe(before!.sha);
});

test('B2 The slice 2 sandbox dies 3 times', async ({ page, stack, user }) => {
  test.setTimeout(8 * 60_000);
  await leaveBootGrace(stack);
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Audit log', {
      slices: [
        { seq: 1, tasks: 1, title: 'Log store' },
        { seq: 2, tasks: 2, title: 'Log writer' },
        { seq: 3, tasks: 1, title: 'Log page', parent: 2 },
      ],
      // Slice 2's sandbox exits after its first merged task, in each of 3 generations.
      crashSandbox: { job: 'slice', sliceSeq: 2, times: 3 },
    }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: true,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText('Audit log');

  const target = { job: 'slice', sliceSeq: 2 } as const;
  await crashAndFind(stack, runId, target, 1);
  await run.expectSlice(2, 'Recovering');
  await run.expectActivity('Recovering slice 2');
  await crashAndFind(stack, runId, target, 2);
  await crashAndFind(stack, runId, target, 3);

  // The third death fails slice 2 as ours; slice 3, its child, never builds; slice 1 is published.
  await run.expectSlice(2, 'Failed');
  await run.expectSlice(3, 'Skipped');
  await run.expectStatus('Partly done', { timeout: 2 * 60_000 });
  await run.expectSlice(1, 'Passed');
  await run.expectEndMessage('Slice 2 failed because of a problem on our side.');
  await run.expectPrLink('acme/api');

  await expectRunEnd(stack, runId, { status: 'partial', endReason: null, refunded: true });
  expect((await sliceRows(stack, runId)).map((s) => s.state)).toEqual(['passed', 'failed', 'skipped']);
  expect((await sandboxesOf(stack, runId, target)).map((b) => b.generation)).toEqual([1, 2, 3]);
  expect(await sandboxesOf(stack, runId, { job: 'slice', sliceSeq: 3 })).toEqual([]);
  expect((await runRow(stack, runId)).endKind).toBe('ours');
});

type B3Phase = 'setup' | 'planning' | 'building';

const B3: Record<B3Phase, { status: string; label: string }> = {
  setup: { status: 'setting_up', label: 'Setting up' },
  planning: { status: 'planning', label: 'Planning' },
  building: { status: 'running', label: 'Running' },
};

/**
 * The main sandbox dies 3 times in `phase`: after the first two deaths the run recovers and goes
 * on from its checkpoint, in the same step; the third ends it `failed`, as ours, refunded.
 * Building happens in the main sandbox only on a Codex subscription run.
 */
async function mainDiesThreeTimes(page: Page, stack: Stack, user: E2EUser, phase: B3Phase): Promise<void> {
  await leaveBootGrace(stack);
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const building = phase === 'building';
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd(`Main dies in ${phase}`, {
      tasks: 2,
      ...(building
        ? { slowTask: { seq: 2, ms: 150_000 } }
        : { slowPhase: { phase, ms: 60_000 } }),
    }),
    ...(building
      ? { provider: 'codex', accessMode: 'subscription' }
      : { provider: 'claude', accessMode: 'api_key' }),
    slicePrs: false,
  });
  // A Codex subscription run signs in (the fake finishes once the file exists), after each recovery too.
  if (building) finishCodexSignIn(stack, runId);

  const run = new RunPage(page);
  await run.goto(runId);
  const { status, label } = B3[phase];
  const main = { job: 'main' } as const;
  let merged: Awaited<ReturnType<typeof taskRows>>[number] | undefined;

  for (const generation of [1, 2, 3]) {
    await untilLive(stack, runId, main, generation, { timeout: 90_000 });
    await untilRunStatus(stack, runId, status, { timeout: 90_000 });
    await run.expectStatus(label);
    // Planning: the checkpoint saved when setup ended is what the next sandbox restores.
    if (phase === 'planning' && generation === 1)
      await expect
        .poll(async () => (await runRow(stack, runId)).checkpointRef, {
          message: "the run's checkpoint after setup is saved",
        })
        .not.toBeNull();
    if (building && generation === 1) {
      await untilMergedAndSaved(stack, runId, 1, 1);
      merged = (await taskRows(stack, runId)).find((t) => t.state === 'merged');
    }
    await killAndFind(stack, runId, main);
    if (generation === 3) break;
    // The run recovers: a new main sandbox restores the checkpoint and the run is back in its step.
    expect(['recovering', status, 'signing_in']).toContain((await runRow(stack, runId)).status);
    await untilLive(stack, runId, main, generation + 1, { timeout: 90_000 });
    await untilRunStatus(stack, runId, status, { timeout: 90_000 });
    await run.expectStatus(label);
    // Setup has no checkpoint before it: the new sandbox sets up again.
    if (phase !== 'setup') await run.expectActivity('Restored the saved work');
  }

  await run.expectStatus('Failed', { timeout: 2 * 60_000 });
  await run.expectEndMessage("Failed: this was our fault. You weren't charged.");
  await run.expectEndMessage('Refunded');

  await expectRunEnd(stack, runId, { status: 'failed', endReason: 'internal_error', refunded: true });
  const row = await runRow(stack, runId);
  expect(row.endKind).toBe('ours');
  expect(row.recoveryCount).toBe(2);
  const statuses = await runStatuses(stack, runId);
  expect(statuses.filter((s) => s === 'recovering')).toHaveLength(2);
  // Three main sandboxes, none of them live.
  const boxes = await sandboxesOf(stack, runId, main);
  expect(boxes.map((b) => b.generation)).toEqual([1, 2, 3]);
  expect(boxes.every((b) => b.status === 'lost' || b.status === 'destroyed')).toBe(true);
  if (merged) {
    // The task merged before the first death was kept by both recoveries.
    const kept = (await taskRows(stack, runId)).find((t) => t.id === merged!.id)!;
    expect(kept.state).toBe('merged');
    expect(kept.attempt).toBe(merged.attempt);
  }
}

test('B3 The main sandbox dies during setup, planning and building (setup)', async ({ page, stack, user }) => {
  test.setTimeout(8 * 60_000);
  await mainDiesThreeTimes(page, stack, user, 'setup');
});

test('B3 The main sandbox dies during setup, planning and building (planning)', async ({ page, stack, user }) => {
  test.setTimeout(8 * 60_000);
  await mainDiesThreeTimes(page, stack, user, 'planning');
});

test('B3 The main sandbox dies during setup, planning and building (building)', async ({ page, stack, user }) => {
  test.setTimeout(8 * 60_000);
  await mainDiesThreeTimes(page, stack, user, 'building');
});

test('B4 The main sandbox dies on a Claude subscription run', async ({ page, stack, user }) => {
  test.setTimeout(8 * 60_000);
  await leaveBootGrace(stack);
  const runs = await onboard(page, stack, user, { repos: ['acme/api'], claude: 'subscription' });
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Dark mode', { tasks: 2, slowTask: { seq: 2, ms: 45_000 } }),
    provider: 'claude',
    accessMode: 'subscription',
    slicePrs: false,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await run.expectStatus('Waiting for sign-in');
  expect(await run.signInLink()).toContain('claude.ai');
  await run.submitSignInCode('valid-code');
  await run.expectStatus('Running', { timeout: 90_000 });

  // The slice sandbox reaches Claude through the main sandbox (the login relay): kill the relay mid-build.
  const kept = (await untilMergedAndSaved(stack, runId, 1, 1)).find((t) => t.state === 'merged')!;
  await untilLive(stack, runId, { job: 'main' }, 1);
  await killAndFind(stack, runId, { job: 'main' });

  // The new main sandbox has no login: the page asks to sign in again.
  await run.expectStatus('Waiting for sign-in', { timeout: 90_000 });
  await run.expectEndMessage("The run's workspace had to restart, so please sign in again.");
  await run.submitSignInCode('valid-code');
  await run.expectStatus('Running', { timeout: 90_000 });

  await run.expectStatus('Done', { timeout: 3 * 60_000 });
  await run.expectPrLink('acme/api');

  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
  const statuses = await runStatuses(stack, runId);
  expect(statuses.slice(statuses.indexOf('recovering'))).toContain('signing_in');
  expect((await sandboxesOf(stack, runId, { job: 'main' })).map((b) => b.generation)).toEqual([1, 2]);
  // The slice sandbox waited, paused, and was never replaced: its merged task wasn't built again.
  expect((await sandboxesOf(stack, runId, { job: 'slice', sliceSeq: 1 })).map((b) => b.generation)).toEqual([1]);
  const again = (await sliceTasks(stack, runId, 1)).find((t) => t.id === kept.id)!;
  expect(again.attempt).toBe(kept.attempt);
  expect(again.startedAt?.getTime()).toBe(kept.startedAt?.getTime());
});

test('B5 The demo sandbox dies twice', async ({ page, stack, user }) => {
  test.setTimeout(8 * 60_000);
  await leaveBootGrace(stack);
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const runId = await runs.start({
    repos: ['acme/api'],
    // The demo takes a minute to record: long enough to kill its sandbox while it records.
    prd: prd('Invoice PDF', { tasks: 1, demo: { result: 'recorded', ui: true, seconds: 60 } }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  const demo = { job: 'demo', sliceSeq: 1 } as const;
  await untilLive(stack, runId, demo, 1, { timeout: 2 * 60_000 });
  await killAndFind(stack, runId, demo);
  // One more try, in a new demo sandbox, which dies too.
  await untilLive(stack, runId, demo, 2, { timeout: 90_000 });
  await killAndFind(stack, runId, demo);

  await run.expectStatus('Done', { timeout: 3 * 60_000 });
  const link = await run.expectPrLink('acme/api');
  const number = Number(/\/pull\/(\d+)$/.exec((await link.getAttribute('href')) ?? '')?.[1]);
  await expect(page.getByRole('button', { name: 'No demo' }).first()).toBeVisible();

  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
  const pr = stack.github.pullRequests('acme/api').find((p) => p.number === number)!;
  expect(pr.body).toContain('No demo');
  expect((await sandboxesOf(stack, runId, demo)).map((b) => b.generation)).toEqual([1, 2]);
});

test('B6 A slice sandbox dies after its bundles were saved', async ({ page, stack, user }) => {
  test.setTimeout(8 * 60_000);
  await leaveBootGrace(stack);
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Team invites', {
      slices: [
        { seq: 1, tasks: 2, title: 'Invite model' },
        { seq: 2, tasks: 1, title: 'Invite emails' },
      ],
      // Each slice sandbox waits a minute between its saved bundles and its `slice_finished`.
      slowPhase: { phase: 'slice_finish', ms: 60_000 },
    }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: true,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  const target = { job: 'slice', sliceSeq: 1 } as const;
  await expect
    .poll(
      async () =>
        (await sliceRows(stack, runId))[0]?.state === 'passed' && (await bundlesSaved(stack, runId, 1)),
      { message: "slice 1 passed and its bundle is saved", timeout: 2 * 60_000 },
    )
    .toBe(true);
  await run.expectSlice(1, 'Passed');
  const before = await sliceTasks(stack, runId, 1);
  const victim = await newestSandbox(stack, runId, target);
  expect(victim?.status).toBe('running');

  await killAndFind(stack, runId, target);

  await run.expectStatus('Done', { timeout: 3 * 60_000 });
  await run.expectSlice(1, 'Passed');
  await run.expectSlice(2, 'Passed');
  await run.expectPrLink('acme/api');

  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
  // Nothing was rebuilt: no new sandbox for slice 1, and none of its tasks ran again.
  expect((await sandboxesOf(stack, runId, target)).map((b) => b.generation)).toEqual([1]);
  const after = await sliceTasks(stack, runId, 1);
  expect(after.map((t) => [t.id, t.state, t.attempt, t.startedAt?.getTime()])).toEqual(
    before.map((t) => [t.id, 'merged', t.attempt, t.startedAt?.getTime()]),
  );
  expect((await sliceRows(stack, runId)).map((s) => s.state)).toEqual(['passed', 'passed']);
});

test('B9 A sandbox hangs (SIGSTOP)', async ({ page, stack, user }) => {
  test.setTimeout(8 * 60_000);
  await leaveBootGrace(stack);
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Usage export', { tasks: 2, slowTask: { seq: 2, ms: 45_000 } }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  const target = { job: 'slice', sliceSeq: 1 } as const;
  await untilMergedAndSaved(stack, runId, 1, 1);
  const hung = await untilLive(stack, runId, target, 1);
  await hangSandbox(stack, runId, target);

  // A minute of silence isn't enough: the provider says it's running, so it's left alone.
  await advanceQuietly(stack, runId, 61_000, hung.id);
  await runWatchdog(stack);
  expect((await newestSandbox(stack, runId, target))?.generation).toBe(1);
  expect((await newestSandbox(stack, runId, target))?.status).toBe('running');

  // Past 2 minutes of silence it's replaced. (A request it sent just before it stopped may land
  // late and count as news: the clock then moves on until it has been silent for 2 minutes.)
  await expect
    .poll(
      async () => {
        const [row] = await sandboxesOf(stack, runId, target);
        const silent = stack.now() - (row!.lastSeenAt ?? row!.createdAt).getTime();
        if (silent <= 121_000) await advanceQuietly(stack, runId, 122_000 - silent, hung.id);
        await runWatchdog(stack);
        return (await newestSandbox(stack, runId, target))?.generation;
      },
      { message: 'the hung sandbox was replaced', timeout: 60_000 },
    )
    .toBe(2);
  await run.expectActivity('Recovering the build');

  await run.expectStatus('Done', { timeout: 3 * 60_000 });
  await run.expectPrLink('acme/api');

  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
  const boxes = await sandboxesOf(stack, runId, target);
  expect(boxes.map((b) => b.generation)).toEqual([1, 2]);
  expect(boxes[0]!.status === 'lost' || boxes[0]!.status === 'destroyed').toBe(true);
});
