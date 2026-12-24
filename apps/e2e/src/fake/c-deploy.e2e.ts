import type { Page } from '@playwright/test';
import { expectRunEnd, runRow } from '../db.js';
import { advanceClock, holdPullRequests, killServer } from '../faults.js';
import { expect, gate, test } from '../gate.js';
import { RunPage } from '../pages/index.js';
import { prd } from '../scenario.js';
import { onboard } from '../setup.js';
import type { Stack } from '../stack.js';
import {
  attemptsOf,
  expectNoAttemptUsed,
  expectNoDowntimeAlert,
  expectNoSandboxReplaced,
  expectRunStatus,
  expectTaskBuilding,
  FAKE_SIGN_IN_CODE,
  freezeRunner,
  liveSandbox,
  migrationApplied,
  migrationsWithNoop,
  MIN,
  opsAlerts,
  publishJobLocks,
  publishStates,
  runnerLogs,
  signInCodeCount,
  snapshotSandboxes,
  startRun,
  thawRunner,
} from './c-helpers.js';

/**
 * Group C (docs/prd/e2e-suite.md R2): what happens to live runs when the server restarts. A
 * restart stops the server only (the sandboxes' runners go on) and moves the test clock by
 * `downMs`, so a "5-minute deploy" takes no more real time than a short one.
 */

gate();
// Each test restarts the server at least once (a boot takes a while) and some wait on the watchdog.
test.describe.configure({ timeout: 8 * MIN });

const QUESTION_OPTION = 'Follow the PRD’s order';

/** A task that is still building when the server goes down (wall time; the restart takes seconds). */
const SLOW_TASK = { seq: 1, ms: 25_000 };

/** Reloads the run page: its live connection went down with the server. */
async function reload(page: Page, run: RunPage): Promise<void> {
  await page.reload();
  await expect(run.title()).toBeVisible();
}

/** The planner's question is open: the run is paused until the user answers. */
async function expectWaitingForAnswer(page: Page, run: RunPage): Promise<void> {
  await run.expectStatus('Paused, waiting for you', { timeout: 3 * MIN });
  await expect(page.getByRole('link', { name: 'Answer the question' })).toBeVisible();
}

/** The run ends `done` with its PR, in the DB and on its page. */
async function expectDone(page: Page, stack: Stack, run: RunPage, runId: string): Promise<void> {
  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false }, { timeout: 4 * MIN });
  await run.goto(runId);
  await run.expectStatus('Done');
  const link = await run.expectPrLink('acme/api');
  expect(await link.getAttribute('href')).toMatch(/\/acme\/api\/pull\/\d+$/);
}

test('C1 Short deploy (SIGTERM, down 30 s) while building', async ({ page, stack, user }) => {
  const { runId, run } = await startRun(page, stack, user, 'Short deploy', {
    tasks: 2,
    slowTask: SLOW_TASK,
  });
  await expectTaskBuilding(stack, runId, 1);
  await run.expectStatus('Running');
  const before = await snapshotSandboxes(stack, runId);

  await stack.restart({ signal: 'SIGTERM', downMs: 30_000 });
  await reload(page, run);
  await run.expectStatus('Running');

  await expectDone(page, stack, run, runId);
  expect(await run.taskAttempt(1)).toBe(1);
  await expectNoAttemptUsed(stack, runId);
  await expectNoSandboxReplaced(stack, runId, before);
  expect((await runRow(stack, runId)).recoveryCount).toBe(0);
  expectNoDowntimeAlert(stack, runId);
});

test('C2 Long deploy (down 5 min) while building', async ({ page, stack, user }) => {
  // A Claude subscription run: a replaced sandbox would have to sign in again.
  const { runId, run } = await startRun(
    page,
    stack,
    user,
    'Long deploy while building',
    { tasks: 2, slowTask: SLOW_TASK },
    { claude: 'subscription' },
  );
  await expectTaskBuilding(stack, runId, 1);
  const before = await snapshotSandboxes(stack, runId);

  await stack.restart({ signal: 'SIGTERM', downMs: 5 * MIN });
  await reload(page, run);
  await expect(page.getByRole('link', { name: /Open sign-in link/ })).toHaveCount(0);

  await expectDone(page, stack, run, runId);
  await expect(page.getByRole('link', { name: /Open sign-in link/ })).toHaveCount(0);
  expect((await runRow(stack, runId)).signInUrl).toBeNull();
  await expectNoAttemptUsed(stack, runId);
  await expectNoSandboxReplaced(stack, runId, before);
  expect((await runRow(stack, runId)).recoveryCount).toBe(0);
  expectNoDowntimeAlert(stack, runId);
});

test('C2 Long deploy (down 5 min) while waiting for an answer', async ({ page, stack, user }) => {
  const { runId, run } = await startRun(
    page,
    stack,
    user,
    'Long deploy while waiting',
    { tasks: 1, clarify: true },
    { claude: 'subscription', autonomy: 'ask' },
  );
  await expectWaitingForAnswer(page, run);
  const before = await snapshotSandboxes(stack, runId);

  await stack.restart({ signal: 'SIGTERM', downMs: 5 * MIN });
  await reload(page, run);
  await expectWaitingForAnswer(page, run);
  await expect(page.getByRole('link', { name: /Open sign-in link/ })).toHaveCount(0);
  await run.answerQuestion(QUESTION_OPTION);

  await expectDone(page, stack, run, runId);
  await expect(page.getByRole('link', { name: /Open sign-in link/ })).toHaveCount(0);
  expect((await runRow(stack, runId)).signInUrl).toBeNull();
  await expectNoAttemptUsed(stack, runId);
  await expectNoSandboxReplaced(stack, runId, before);
  expect((await runRow(stack, runId)).recoveryCount).toBe(0);
  expectNoDowntimeAlert(stack, runId);
});

test('C3 Hard kill (SIGKILL) while a PR is publishing', async ({ page, stack, user }) => {
  const { runId, run } = await startRun(page, stack, user, 'Hard kill while publishing', {
    tasks: 1,
    slowTask: { seq: 1, ms: 10_000 },
  });
  await expectTaskBuilding(stack, runId, 1);
  // GitHub holds every PR creation with no answer from now on: the publish job pushes, asks for
  // the PR and stays locked by this server's worker, waiting for the answer.
  await holdPullRequests(stack, true);
  // (The server's GitHub client gives up after 30 s, so the kill follows right away.)
  let killedWorker: string | null = null;
  await expect
    .poll(
      async () => {
        const locks = await publishJobLocks(stack, runId);
        killedWorker = locks.length === 1 && stack.github.heldPullRequests() > 0 ? locks[0]! : null;
        return killedWorker;
      },
      { message: 'a worker holds the publish job, waiting on GitHub', timeout: 3 * MIN, intervals: [250] },
    )
    .toEqual(expect.any(String));

  // The hard kill lands while the publish job is locked; GitHub answers again before the new
  // server starts.
  await killServer(stack, { whileDown: () => holdPullRequests(stack, false) });
  // The killed worker's heartbeat is fresh: its lock is still held, so nothing publishes yet.
  expect(await publishJobLocks(stack, runId), 'the killed worker still holds the publish job').toEqual([killedWorker]);
  const ours = () => stack.github.pullRequests('acme/api').filter((pr) => pr.createdBy === user.githubLogin);
  expect(ours()).toHaveLength(0);
  await reload(page, run);
  await run.expectStatus('Opening PRs');
  // Within 2 minutes of test-clock time the killed worker's heartbeat is stale; the watchdog
  // (once a real minute) frees its lock (R4.3), and the publish runs again.
  await advanceClock(stack, 2 * MIN);
  await expect
    .poll(async () => (await publishJobLocks(stack, runId)).includes(killedWorker!), {
      message: "the killed worker's lock is freed",
      timeout: 3 * MIN,
    })
    .toBe(false);
  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false }, { timeout: 3 * MIN });

  await reload(page, run);
  await run.expectStatus('Done');
  const link = await run.expectPrLink('acme/api');
  expect(await link.getAttribute('href')).toMatch(/\/acme\/api\/pull\/\d+$/);
  expect(ours()).toHaveLength(1);
  expect(await publishStates(stack, runId)).toEqual(['published']);
  await expectNoAttemptUsed(stack, runId);
});

test('C5 Deploy right after the user pastes the sign-in code', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user, { repos: ['acme/api'], claude: 'subscription' });
  const runId = await runs.start({
    repos: ['acme/api'],
    prd: prd('Deploy after the sign-in code', { tasks: 1 }),
    provider: 'claude',
    accessMode: 'subscription',
    slicePrs: false,
  });
  const run = new RunPage(page);
  await run.goto(runId);
  await run.expectStatus('Waiting for sign-in', { timeout: 2 * MIN });
  expect(await run.signInLink()).toContain('fake=1');

  // The runner is frozen, so the code can't be taken before the deploy: it waits in the DB.
  const main = await liveSandbox(stack, runId, 'main');
  freezeRunner(stack, main.providerSandboxId!);
  try {
    await run.submitSignInCode(FAKE_SIGN_IN_CODE);
    await expect.poll(() => signInCodeCount(stack, runId), { message: 'the code is stored' }).toBe(1);

    await stack.restart({ signal: 'SIGTERM', downMs: 30_000 });
    expect(await signInCodeCount(stack, runId), 'the code survived the deploy').toBe(1);
    expect((await runRow(stack, runId)).status).toBe('signing_in');
  } finally {
    thawRunner(stack, main.providerSandboxId!);
  }

  await expectRunStatus(stack, runId, ['running'], 3 * MIN);
  await reload(page, run);
  await run.expectStatus('Running');
  await expect.poll(() => signInCodeCount(stack, runId), { message: 'no code is left' }).toBe(0);

  await expectDone(page, stack, run, runId);
  expect(await signInCodeCount(stack, runId)).toBe(0);
  const row = await runRow(stack, runId);
  expect(row.signInUrl).toBeNull();
  expect(row.recoveryCount).toBe(0);
});

test('C6 Deploy while API-key agents are calling the AI', async ({ page, stack, user }) => {
  // Ten tasks one after the other: each one's agent calls Claude through the server's gateway.
  const { runId, run } = await startRun(page, stack, user, 'Deploy while calling the AI', {
    tasks: 10,
    chain: true,
    taskSeconds: 2,
  });
  await expectTaskBuilding(stack, runId, 2);
  const attempts = await attemptsOf(stack, runId);
  const before = await snapshotSandboxes(stack, runId);

  await stack.restart({
    signal: 'SIGTERM',
    downMs: 30_000,
    // An agent's call finds the gateway gone: the runner waits for the AI instead of failing.
    whileDown: () =>
      expect
        .poll(async () => (await runnerLogs(stack, runId)).includes('waiting for the AI provider'), {
          message: 'an agent called the AI while the server was down',
          timeout: MIN,
        })
        .toBe(true),
  });
  await reload(page, run);

  await expectDone(page, stack, run, runId);
  expect(await attemptsOf(stack, runId)).toEqual(attempts);
  await expectNoAttemptUsed(stack, runId);
  expect(await run.taskAttempt(2)).toBe(1);
  await expectNoSandboxReplaced(stack, runId, before);
  expect((await runRow(stack, runId)).waitingForAiSince ?? null).toBeNull();
  // The checkpoints the runner couldn't save while the server was down aren't failures.
  expect(opsAlerts(stack, runId)).not.toContain('checkpoint_failed');
  expectNoDowntimeAlert(stack, runId);
});

test('C7 Deploy while the run waits for an answer, answered after the restart', async ({ page, stack, user }) => {
  const { runId, run } = await startRun(page, stack, user, 'Deploy while waiting', {
    tasks: 1,
    clarify: true,
  }, { autonomy: 'ask' });
  await expectWaitingForAnswer(page, run);

  await stack.restart({ signal: 'SIGTERM', downMs: 30_000 });
  await reload(page, run);
  await expectWaitingForAnswer(page, run);
  await run.answerQuestion(QUESTION_OPTION);

  await expectDone(page, stack, run, runId);
  await expectNoAttemptUsed(stack, runId);
});

test('C8 A migration applied by the restart while runs are active', async ({ page, stack, user }) => {
  const runs = await onboard(page, stack, user, { repos: ['acme/api'] });
  const ids: string[] = [];
  for (const title of ['Migrated run one', 'Migrated run two'])
    ids.push(
      await runs.start({
        repos: ['acme/api'],
        prd: prd(title, { tasks: 2, slowTask: SLOW_TASK }),
        provider: 'claude',
        accessMode: 'api_key',
        slicePrs: false,
      }),
    );
  const before: Record<string, Awaited<ReturnType<typeof snapshotSandboxes>>> = {};
  for (const id of ids) {
    await expectTaskBuilding(stack, id, 1);
    before[id] = await snapshotSandboxes(stack, id);
  }

  const migration = migrationsWithNoop();
  try {
    expect(await migrationApplied(stack, migration.when)).toBe(false);
    await stack.restart({ signal: 'SIGTERM', downMs: 30_000, env: { GX_MIGRATIONS_DIR: migration.dir } });
    expect(await migrationApplied(stack, migration.when), `${migration.tag} is applied`).toBe(true);
  } finally {
    migration.cleanup();
  }

  const run = new RunPage(page);
  for (const id of ids) {
    await run.goto(id);
    await expectDone(page, stack, run, id);
    await expectNoAttemptUsed(stack, id);
    await expectNoSandboxReplaced(stack, id, before[id]!);
  }
});
