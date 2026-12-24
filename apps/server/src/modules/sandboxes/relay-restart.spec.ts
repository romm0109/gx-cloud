import {
  notifications,
  runnerCommands,
  runs,
  sandboxes,
  sliceRepos,
  slices,
} from '@graph-execution-cloud/db';
import { and, asc, eq } from 'drizzle-orm';
import { deadlineRun } from '../../../test/deadlines.js';
import {
  createTestDeps,
  runJobsUntilIdle,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedSandbox, withTx } from '../../../test/runs.js';
import { signIn } from '../deadlines/sign-in.js';
import { resumePublishingJob } from '../prs/github-hold.js';
import { afterRelaySignedIn, RELAY_SIGN_IN_TIMEOUT_DETAIL } from './relay-restart.js';

let deps: TestDeps;

beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});
beforeEach(() => deps.clock.set(TEST_START_TIME));

const HOUR = 3600_000;

const runOf = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const sandboxesOf = (runId: string) =>
  deps.db
    .select()
    .from(sandboxes)
    .where(eq(sandboxes.runId, runId))
    .orderBy(asc(sandboxes.job), asc(sandboxes.generation));

/**
 * A Claude subscription run waiting for GitHub (`holdRunForGitHub` shut its sandboxes down, the
 * main one with the login relay): its one passed slice waits for its demo and its PR.
 */
async function heldRelayRun() {
  const r = await deadlineRun(deps, 'waiting_for_github');
  const now = deps.clock.now();
  await deps.db
    .update(runs)
    .set({
      accessMode: 'subscription',
      provider: 'claude',
      checkpointRef: 'checkpoints/run.tar.zst',
      checkpointPhase: 'running',
      githubBlockedAt: now,
      githubHoldUntil: new Date(now.getTime() + 7 * 24 * HOUR),
    })
    .where(eq(runs.id, r.run.id));
  const [slice] = await deps.db
    .insert(slices)
    .values({ runId: r.run.id, seq: 1, title: 'S1', summary: 'slice 1', state: 'passed' })
    .returning();
  await deps.db.insert(sliceRepos).values({
    sliceId: slice!.id,
    runRepoId: r.runRepo.id,
    headBranch: 'gx/run-s1',
    baseRef: 'main',
    bundleKey: 'bundles/s1.bundle',
    publishState: 'waiting_for_github',
  });
  const main = await seedSandbox(deps, r.run.id, { status: 'destroyed' });
  await deps.db
    .update(sandboxes)
    .set({ destroyedAt: now })
    .where(eq(sandboxes.id, main.sandbox.id));
  return { ...r, slice: slice! };
}

/** GitHub is connected again: `resume_publishing`, then the sandboxes it queued are created. */
async function reconnect(userId: string) {
  await resumePublishingJob({ userId }, deps);
  await runJobsUntilIdle(deps, { only: ['create_sandbox'] });
}

describe('the login relay comes back after the GitHub hold (R6)', () => {
  it('starts the main sandbox again before the demo, and the demo only once signed in', async () => {
    const r = await heldRelayRun();
    await reconnect(r.user.id);

    let run = await runOf(r.run.id);
    expect(run.status).toBe('recovering');
    expect(run.relayRestartTo).toBe('opening_prs');
    expect(run.githubHoldUntil).toBeNull();
    // A new main sandbox for the relay, and no demo sandbox yet: it couldn't reach Claude.
    expect((await sandboxesOf(r.run.id)).map((s) => [s.job, s.generation])).toEqual([
      ['main', 1],
      ['main', 2],
    ]);

    // The new main sandbox signed in (its hello moved the run to `signing_in`).
    await deps.db.update(runs).set({ status: 'signing_in' }).where(eq(runs.id, r.run.id));
    await withTx(deps.db, async (tx) => {
      const [locked] = await tx.select().from(runs).where(eq(runs.id, r.run.id)).for('update');
      expect(await afterRelaySignedIn(tx, deps, locked!, {})).toBe('opening_prs');
    });
    await runJobsUntilIdle(deps, { only: ['create_sandbox'] });

    run = await runOf(r.run.id);
    expect(run.status).toBe('opening_prs');
    expect(run.relayRestartTo).toBeNull();
    const demo = (await sandboxesOf(r.run.id)).find((s) => s.job === 'demo')!;
    // Attempt 1: the wait cost the demo nothing.
    expect(demo).toMatchObject({ sliceId: r.slice.id, restarts: 0 });
  });

  it('nobody signs in: the slice publishes without its demo, and the run isn’t cancelled', async () => {
    const r = await heldRelayRun();
    await reconnect(r.user.id);
    await deps.db
      .update(runs)
      .set({ status: 'signing_in', signInExpiresAt: deps.clock.now() })
      .where(eq(runs.id, r.run.id));
    deps.clock.advance(60_000);
    await signIn.handle(deps, r.run.id, deps.clock.now());

    const run = await runOf(r.run.id);
    expect(run.status).toBe('opening_prs');
    expect(run.relayRestartTo).toBeNull();
    expect(run.signInExpiresAt).toBeNull();
    const shutdowns = await deps.db
      .select()
      .from(runnerCommands)
      .where(and(eq(runnerCommands.runId, r.run.id), eq(runnerCommands.type, 'shutdown')));
    const main = (await sandboxesOf(r.run.id)).find((s) => s.job === 'main' && s.generation === 2)!;
    expect(shutdowns.map((c) => c.sandboxId)).toEqual([main.id]);
    const [slice] = await deps.db.select().from(slices).where(eq(slices.id, r.slice.id));
    expect(slice!.demo).toMatchObject({ status: 'skipped', detail: RELAY_SIGN_IN_TIMEOUT_DETAIL });
    const skipped = await deps.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.runId, r.run.id), eq(notifications.kind, 'demo_skipped')));
    expect(skipped).toHaveLength(1);
    await runJobsUntilIdle(deps, { only: ['create_sandbox'] });
    expect((await sandboxesOf(r.run.id)).some((s) => s.job === 'demo')).toBe(false);
  });

  it('an API key run needs no relay: its demo starts at once', async () => {
    const r = await heldRelayRun();
    await deps.db.update(runs).set({ accessMode: 'api_key' }).where(eq(runs.id, r.run.id));
    await reconnect(r.user.id);
    const run = await runOf(r.run.id);
    expect(run.status).toBe('opening_prs');
    expect(run.relayRestartTo).toBeNull();
    expect((await sandboxesOf(r.run.id)).map((s) => [s.job, s.generation])).toEqual([
      ['demo', 1],
      ['main', 1],
    ]);
  });
});
