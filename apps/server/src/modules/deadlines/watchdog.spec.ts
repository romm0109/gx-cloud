import {
  githubConnections,
  runEvents,
  runs,
  sandboxRequests,
  sandboxes,
  sliceRepos,
  slices,
  tasks,
  workerInstances,
} from '@graph-execution-cloud/db';
import { and, asc, eq, isNull } from 'drizzle-orm';
import Fastify from 'fastify';
import { deadlineRun } from '../../../test/deadlines.js';
import { isHoursRefunded } from '../../../test/usage.js';
import {
  createTestDeps,
  runJobsUntilIdle,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedSandbox, withTx } from '../../../test/runs.js';
import { devRoutes } from '../../dev-routes.js';
import { resumePublishingJob } from '../prs/github-hold.js';
import { retryRepoAccess } from '../prs/repo-access.js';
import { markRepoAccessLost } from '../prs/repo-access-lost.js';
import { PLAN_LIMITS } from '../usage/limits.js';
import { scheduleDemo } from '../sandboxes/demo-jobs.js';
import { scheduleSlices } from '../sandboxes/slice-jobs.js';
import { replaceSandbox } from '../sandboxes/slice-recovery.js';
import { resumeSliceSandboxes } from '../sandboxes/pause-jobs.js';
import { syncRunAiWait } from '../runs/ai-wait.js';
import { SANDBOX_MAX_LIFETIME_SECONDS } from '../sandboxes/jobs.js';
import { admit } from '../sandboxes/admission.js';
import { checkLifetime, checkNoWorker, warnLongTasks, watchdog } from './watchdog.js';

let deps: TestDeps;

beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});
beforeEach(() => deps.clock.set(TEST_START_TIME));

/** A sandbox spec's fixed size (the config defaults). */
const SIZE = { cpu: 2048, memoryMb: 4096, diskGb: 20 };
const MIN = 60_000;
const advance = (ms: number) => deps.clock.advance(ms);

/**
 * A sandbox request still waiting for a slot. As a new run's (priority 2) under a cap whose
 * headroom is never met (`capFull`), so the watchdog's `grant_sandboxes` part leaves it waiting.
 */
async function waitingRequest(
  runId: string,
  payload: { generation: number; job?: 'main' | 'slice'; sliceId?: string },
  requestedAt = deps.clock.now(),
) {
  const [req] = await deps.db
    .insert(sandboxRequests)
    .values({
      runId,
      job: payload.job ?? 'main',
      sliceId: payload.sliceId ?? null,
      generation: payload.generation,
      priority: 2,
      payload: { runId, ...payload },
      jobKey: `create_sandbox:${runId}:${payload.job ?? 'main'}:${payload.sliceId ?? null}:${payload.generation}`,
      requestedAt,
    })
    .returning();
  return req!;
}

/** Turns the sandbox cap on, with a new run's headroom that is never met; returns the undo. */
function capFull() {
  const before = {
    cap: deps.config.MAX_SANDBOXES,
    headroom: deps.config.SANDBOX_NEW_RUN_HEADROOM,
  };
  deps.config.MAX_SANDBOXES = 100_000;
  deps.config.SANDBOX_NEW_RUN_HEADROOM = 100_000;
  return () => {
    deps.config.MAX_SANDBOXES = before.cap;
    deps.config.SANDBOX_NEW_RUN_HEADROOM = before.headroom;
  };
}

/** The `ops_alert` checks logged for `runId` while `fn` runs. */
async function alertsDuring(runId: string, fn: () => Promise<void>) {
  const spy = vi.spyOn(deps.logger, 'error');
  try {
    await fn();
    return spy.mock.calls
      .map(([o]) => o as { event?: string; check?: string; runId?: string })
      .filter((o) => o.event === 'ops_alert' && o.runId === runId)
      .map((o) => o.check);
  } finally {
    spy.mockRestore();
  }
}

const runOf = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const sandboxesOf = (runId: string) =>
  deps.db
    .select()
    .from(sandboxes)
    .where(eq(sandboxes.runId, runId))
    .orderBy(asc(sandboxes.createdAt), asc(sandboxes.generation));
const sliceOf = async (runId: string, seq: number) =>
  (
    await deps.db
      .select()
      .from(slices)
      .where(and(eq(slices.runId, runId), eq(slices.seq, seq)))
  )[0]!;

/** A `running` sliced run with `n` root slices of `tasksEach` tasks, and its slice sandboxes created. */
async function slicedRun(n = 1, tasksEach = 4) {
  const r = await deadlineRun(deps, 'running');
  await deps.db
    .update(runs)
    .set({ limits: PLAN_LIMITS.free })
    .where(eq(runs.id, r.run.id));
  for (let s = 1; s <= n; s++) {
    const [row] = await deps.db
      .insert(slices)
      .values({ runId: r.run.id, seq: s, title: `S${s}`, summary: `slice ${s}` })
      .returning();
    await deps.db.insert(sliceRepos).values({
      sliceId: row!.id,
      runRepoId: r.runRepo.id,
      headBranch: `gx/run-s${s}`,
      baseRef: 'main',
    });
    for (let t = 1; t <= tasksEach; t++)
      await deps.db.insert(tasks).values({
        runId: r.run.id,
        seq: s * 100 + t,
        engineTaskId: `s${s}t${t}`,
        runRepoId: r.runRepo.id,
        sliceId: row!.id,
        title: `Task ${s}.${t}`,
        spec: 'do it',
        provider: 'claude',
      });
  }
  await withTx(deps.db, (tx) => scheduleSlices(tx, deps, r.run.id));
  await runJobsUntilIdle(deps, { only: ['create_sandbox'] });
  return r;
}

/** Says hello for every live sandbox of the run: they reported just now. */
const report = (runId: string) =>
  deps.db
    .update(sandboxes)
    .set({ lastSeenAt: deps.clock.now(), status: 'running' })
    .where(and(eq(sandboxes.runId, runId), eq(sandboxes.status, 'creating')));

describe('the watchdog', () => {
  it('trips a silent sandbox at 2 minutes, with one alert', async () => {
    const r = await deadlineRun(deps, 'running');
    const { sandbox } = await seedSandbox(deps, r.run.id, { status: 'running' });
    deps.fakes.sandboxes.sandboxes.set(sandbox.providerSandboxId!, {
      providerId: sandbox.providerSandboxId!,
      state: 'running',
      spec: { runId: r.run.id, generation: 1, env: {}, allowOut: [], maxLifetimeSeconds: 1, resources: SIZE },
    });
    await deps.db
      .update(sandboxes)
      .set({ lastSeenAt: deps.clock.now() })
      .where(eq(sandboxes.id, sandbox.id));
    await deps.db
      .update(runs)
      .set({ stepStartedAt: deps.clock.now() })
      .where(eq(runs.id, r.run.id));

    advance(90_000);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
    expect((await runOf(r.run.id)).status).toBe('running');

    advance(40_000);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual(['silent']);
    expect((await runOf(r.run.id)).status).toBe('recovering');
    // The sandbox is marked lost: checking again alerts nothing.
    advance(MIN);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
  });

  it('leaves a sandbox alone while the run waits for the user, however long it was quiet', async () => {
    const r = await deadlineRun(deps, 'waiting_for_you');
    const { sandbox } = await seedSandbox(deps, r.run.id, { status: 'running' });
    deps.fakes.sandboxes.sandboxes.set(sandbox.providerSandboxId!, {
      providerId: sandbox.providerSandboxId!,
      state: 'running',
      spec: { runId: r.run.id, generation: 1, env: {}, allowOut: [], maxLifetimeSeconds: 1, resources: SIZE },
    });
    await deps.db
      .update(sandboxes)
      .set({ lastSeenAt: deps.clock.now() })
      .where(eq(sandboxes.id, sandbox.id));
    advance(3 * 60 * MIN);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).not.toContain('silent');
    expect((await sandboxesOf(r.run.id)).every((s) => s.status !== 'lost')).toBe(true);
  });

  describe('while the sandbox waits for the AI provider', () => {
    /** A run in `status` whose one main sandbox has waited for the AI since now, with a fresh heartbeat. */
    async function waitingRun(status: 'running' | 'planning' = 'running') {
      const r = await deadlineRun(deps, status);
      const { sandbox } = await seedSandbox(deps, r.run.id, {
        status: 'running',
        stepDeadlineAt: new Date(deps.clock.now().getTime() + 10 * MIN),
      });
      deps.fakes.sandboxes.sandboxes.set(sandbox.providerSandboxId!, {
        providerId: sandbox.providerSandboxId!,
        state: 'running',
        spec: { runId: r.run.id, generation: 1, env: {}, allowOut: [], maxLifetimeSeconds: 1, resources: SIZE },
      });
      const now = deps.clock.now();
      await deps.db
        .update(sandboxes)
        .set({ lastSeenAt: now, waitingForAiSince: now })
        .where(eq(sandboxes.id, sandbox.id));
      await deps.db
        .update(runs)
        .set({ stepStartedAt: now, waitingForAiSince: now })
        .where(eq(runs.id, r.run.id));
      return { ...r, sandbox };
    }
    const heartbeat = (id: string) =>
      deps.db.update(sandboxes).set({ lastSeenAt: deps.clock.now() }).where(eq(sandboxes.id, id));

    it('no silent, step_deadline or no_progress trip with a fresh heartbeat; silent once the heartbeat stops', async () => {
      const r = await waitingRun();
      // Past the sandbox's step deadline (10 min) and the build's no-progress limit (20 min).
      advance(3 * 60 * MIN);
      await heartbeat(r.sandbox.id);
      expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
      expect((await runOf(r.run.id)).status).toBe('running');

      // The heartbeat itself goes quiet: the sandbox is dead, waiting or not.
      advance(3 * MIN);
      expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual(['silent']);
      expect((await runOf(r.run.id)).status).toBe('recovering');
    });

    it('the wait doesn’t count toward no_progress: it counts from when the wait cleared', async () => {
      const r = await waitingRun();
      advance(2 * 60 * MIN);
      await heartbeat(r.sandbox.id);
      expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
      // As `ai_resumed` does it; the sandbox's own deadline is the handler's spec.
      await deps.db
        .update(sandboxes)
        .set({ waitingForAiSince: null, stepDeadlineAt: null })
        .where(eq(sandboxes.id, r.sandbox.id));
      await withTx(deps.db, (tx) => syncRunAiWait(tx, r.run.id, deps.clock.now()));
      expect((await runOf(r.run.id)).waitingForAiSince).toBeNull();

      advance(19 * MIN);
      await heartbeat(r.sandbox.id);
      expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
      advance(2 * MIN);
      await heartbeat(r.sandbox.id);
      expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual(['no_progress']);
    });

    it('planning’s 45 minutes stop while the run waits and go on after it', async () => {
      const r = await waitingRun('planning');
      // 40 minutes of planning before the wait.
      await deps.db
        .update(runs)
        .set({ stepStartedAt: new Date(deps.clock.now().getTime() - 40 * MIN) })
        .where(eq(runs.id, r.run.id));
      // No sandbox step deadline in this one: planning has the run's own limit.
      await deps.db
        .update(sandboxes)
        .set({ stepDeadlineAt: null })
        .where(eq(sandboxes.id, r.sandbox.id));
      advance(2 * 60 * MIN);
      await heartbeat(r.sandbox.id);
      expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
      await deps.db
        .update(sandboxes)
        .set({ waitingForAiSince: null })
        .where(eq(sandboxes.id, r.sandbox.id));
      await withTx(deps.db, (tx) => syncRunAiWait(tx, r.run.id, deps.clock.now()));

      advance(4 * MIN);
      await heartbeat(r.sandbox.id);
      expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
      advance(2 * MIN);
      await heartbeat(r.sandbox.id);
      expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual(['step_deadline']);
    });
  });

  it('replaces an exited slice sandbox, and fails the slice at the third crash (refunded)', async () => {
    const r = await slicedRun(1);
    const alerts: (string | undefined)[] = [];
    for (let gen = 1; gen <= 3; gen++) {
      await report(r.run.id);
      const rows = await sandboxesOf(r.run.id);
      const live = rows.find((s) => s.generation === gen)!;
      expect(live.restarts).toBe(gen - 1);
      // The process exits.
      deps.fakes.sandboxes.lose(live.providerSandboxId!);
      advance(3 * MIN);
      alerts.push(...(await alertsDuring(r.run.id, () => watchdog(deps))));
      if (gen < 3) {
        // The slice shows `recovering`, the run stays `running`.
        expect((await sliceOf(r.run.id, 1)).state).toBe('recovering');
        expect((await runOf(r.run.id)).status).toBe('running');
        await runJobsUntilIdle(deps, { only: ['create_sandbox', 'destroy_sandbox'] });
        expect((await sandboxesOf(r.run.id)).map((s) => s.generation)).toContain(gen + 1);
      }
    }
    expect(alerts).toEqual(['exited', 'exited', 'exited', 'run_failed']);
    const run = await runOf(r.run.id);
    expect(run.status).toBe('failed');
    expect(run.endKind).toBe('ours');
    expect((await sliceOf(r.run.id, 1)).state).toBe('failed');
    expect(await isHoursRefunded(deps, r.run.id)).toBe(true);
    // Nothing is left alive.
    await runJobsUntilIdle(deps, { only: ['destroy_sandbox'] });
    expect((await sandboxesOf(r.run.id)).every((s) => s.status === 'destroyed' || s.status === 'lost')).toBe(true);
  });

  it('a lost slice sandbox: compute counts up to its last report, or goes on while another slice builds', async () => {
    const start = deps.clock.now();
    const ago = (min: number) => new Date(start.getTime() - min * MIN);
    const lose = async (n: number) => {
      const r = await slicedRun(n);
      await deps.db
        .update(slices)
        .set({ state: 'running' })
        .where(eq(slices.runId, r.run.id));
      await deps.db
        .update(sandboxes)
        .set({ status: 'running', lastSeenAt: start })
        .where(eq(sandboxes.runId, r.run.id));
      await deps.db
        .update(runs)
        .set({ computeCountingSince: ago(30) })
        .where(eq(runs.id, r.run.id));
      const lost = (await sandboxesOf(r.run.id)).find((s) => s.job === 'slice')!;
      await deps.db
        .update(sandboxes)
        .set({ lastSeenAt: ago(20) })
        .where(eq(sandboxes.id, lost.id));
      await withTx(deps.db, (tx) => replaceSandbox(tx, deps, lost.id, 'sandbox_lost'));
      return runOf(r.run.id);
    };
    expect(await lose(1)).toMatchObject({
      computeUsedMs: 10 * MIN,
      computeCountingSince: null,
    });
    expect(await lose(2)).toMatchObject({
      computeUsedMs: 0,
      computeCountingSince: ago(30),
    });
  });

  it('an exited slice sandbox while GitHub access is revoked: the slice waits for GitHub, no recovery counted, and builds again on reconnect', async () => {
    const r = await slicedRun(1);
    await report(r.run.id);
    const [first] = await sandboxesOf(r.run.id);
    // GitHub refused the token while the sandbox downloaded the repo: the gateway marked it revoked.
    await deps.db
      .update(githubConnections)
      .set({ status: 'revoked' })
      .where(eq(githubConnections.userId, r.user.id));
    deps.fakes.sandboxes.lose(first!.providerSandboxId!);
    advance(3 * MIN);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual(['exited']);

    const slice = await sliceOf(r.run.id, 1);
    expect(slice.state).toBe('recovering');
    expect(slice.githubHeldAt).not.toBeNull();
    // Nothing else builds: the run waits for GitHub, with the 7-day hold.
    let run = await runOf(r.run.id);
    expect(run.status).toBe('waiting_for_github');
    expect(run.githubHoldUntil).not.toBeNull();
    expect(run.endKind).toBeNull();
    await runJobsUntilIdle(deps, { only: ['create_sandbox', 'destroy_sandbox'] });
    expect((await sandboxesOf(r.run.id)).map((s) => s.generation)).toEqual([1]);
    // The watchdog leaves it alone while it waits.
    advance(10 * MIN);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);

    // Reconnected: the slice builds again from its checkpoint, its restart count unchanged.
    await deps.db
      .update(githubConnections)
      .set({ status: 'active' })
      .where(eq(githubConnections.userId, r.user.id));
    await resumePublishingJob({ userId: r.user.id }, deps);
    run = await runOf(r.run.id);
    expect(run.status).toBe('running');
    expect(run.githubBlockedAt).toBeNull();
    expect(run.githubHoldUntil).toBeNull();
    expect((await sliceOf(r.run.id, 1)).githubHeldAt).toBeNull();
    await runJobsUntilIdle(deps, { only: ['create_sandbox'] });
    const second = (await sandboxesOf(r.run.id)).find((s) => s.generation === 2)!;
    expect(second).toMatchObject({ job: 'slice', sliceId: slice.id, restarts: 0 });
  });

  it('an exited slice sandbox after the user disconnected GitHub: the slice and the run wait for GitHub, no recovery counted', async () => {
    const r = await slicedRun(1);
    await report(r.run.id);
    const [first] = await sandboxesOf(r.run.id);
    await deps.db.delete(githubConnections).where(eq(githubConnections.userId, r.user.id));
    deps.fakes.sandboxes.lose(first!.providerSandboxId!);
    advance(3 * MIN);
    await watchdog(deps);
    expect(await sliceOf(r.run.id, 1)).toMatchObject({
      state: 'recovering',
      githubHeldAt: expect.any(Date),
    });
    expect(await runOf(r.run.id)).toMatchObject({
      status: 'waiting_for_github',
      githubHoldReason: 'github_revoked',
      endKind: null,
    });
    await runJobsUntilIdle(deps, { only: ['create_sandbox', 'destroy_sandbox'] });
    expect((await sandboxesOf(r.run.id)).map((s) => s.generation)).toEqual([1]);
  });

  it('an exited slice sandbox after the clone got a 404 (repo_access_lost): the slice waits for the repo, no recovery or alert, and Try again builds it again', async () => {
    const r = await slicedRun(1);
    await report(r.run.id);
    const [first] = await sandboxesOf(r.run.id);
    // The egress got a 404 for the repo while the sandbox cloned it (R4.5).
    await withTx(deps.db, (tx) =>
      markRepoAccessLost(tx, r.run.id, r.runRepo.fullName, deps.clock.now()),
    );
    deps.fakes.sandboxes.lose(first!.providerSandboxId!);
    advance(3 * MIN);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual(['exited']);

    const slice = await sliceOf(r.run.id, 1);
    expect(slice.state).toBe('recovering');
    expect(slice.githubHeldAt).not.toBeNull();
    let run = await runOf(r.run.id);
    expect(run).toMatchObject({
      status: 'waiting_for_github',
      githubHoldReason: 'repo_access_lost',
      githubHoldRepo: r.runRepo.fullName,
      endKind: null,
    });
    expect(run.githubHoldUntil).not.toBeNull();
    // The connection is fine: it isn't marked revoked.
    const [conn] = await deps.db
      .select()
      .from(githubConnections)
      .where(eq(githubConnections.userId, r.user.id));
    expect(conn?.status).not.toBe('revoked');
    await runJobsUntilIdle(deps, { only: ['create_sandbox', 'destroy_sandbox'] });
    expect((await sandboxesOf(r.run.id)).map((s) => s.generation)).toEqual([1]);

    // Still lost: Try again changes nothing.
    const getRepo = vi.spyOn(deps.github, 'getRepo').mockResolvedValue(null);
    try {
      expect(await retryRepoAccess(deps, r.run.id)).toBe('lost');
      expect((await runOf(r.run.id)).status).toBe('waiting_for_github');
      // Access is back: the slice builds again from its checkpoint, its restart count unchanged.
      getRepo.mockResolvedValue({ canPush: true } as Awaited<ReturnType<typeof deps.github.getRepo>>);
      expect(await retryRepoAccess(deps, r.run.id)).toBe('resumed');
    } finally {
      getRepo.mockRestore();
    }
    run = await runOf(r.run.id);
    expect(run).toMatchObject({
      status: 'running',
      githubBlockedAt: null,
      githubHoldReason: null,
      githubHoldRepo: null,
    });
    expect((await sliceOf(r.run.id, 1)).githubHeldAt).toBeNull();
    await runJobsUntilIdle(deps, { only: ['create_sandbox'] });
    const second = (await sandboxesOf(r.run.id)).find((s) => s.generation === 2)!;
    expect(second).toMatchObject({ job: 'slice', sliceId: slice.id, restarts: 0 });
  });

  it('while GitHub access is revoked, a slice that waits for GitHub leaves the others building, and no new slice starts', async () => {
    const r = await slicedRun(2, 1);
    await report(r.run.id);
    await deps.db
      .update(githubConnections)
      .set({ status: 'revoked' })
      .where(eq(githubConnections.userId, r.user.id));
    const s1 = await sliceOf(r.run.id, 1);
    const box1 = (await sandboxesOf(r.run.id)).find((s) => s.sliceId === s1.id)!;
    deps.fakes.sandboxes.lose(box1.providerSandboxId!);
    advance(3 * MIN);
    // Slice 2's sandbox reported just now.
    const s2 = await sliceOf(r.run.id, 2);
    await deps.db
      .update(sandboxes)
      .set({ lastSeenAt: deps.clock.now() })
      .where(eq(sandboxes.sliceId, s2.id));
    await watchdog(deps);
    expect((await sliceOf(r.run.id, 1)).githubHeldAt).not.toBeNull();
    // Slice 2's sandbox still builds: the run goes on.
    expect((await runOf(r.run.id)).status).toBe('running');
    // A new pending slice wouldn't start either.
    const [s3] = await deps.db
      .insert(slices)
      .values({ runId: r.run.id, seq: 3, title: 'S3', summary: 'slice 3' })
      .returning();
    await withTx(deps.db, (tx) => scheduleSlices(tx, deps, r.run.id));
    await runJobsUntilIdle(deps, { only: ['create_sandbox'] });
    expect((await sandboxesOf(r.run.id)).some((s) => s.sliceId === s3!.id)).toBe(false);
  });

  it('skips the children of a slice that failed and ends partial, refunded, when another slice passed', async () => {
    const r = await slicedRun(2, 1);
    await deps.db
      .update(slices)
      .set({ state: 'passed' })
      .where(and(eq(slices.runId, r.run.id), eq(slices.seq, 2)));
    const s2 = await sliceOf(r.run.id, 2);
    await deps.db
      .update(sandboxes)
      .set({ status: 'destroyed', destroyedAt: deps.clock.now() })
      .where(eq(sandboxes.sliceId, s2.id));
    const s1 = await sliceOf(r.run.id, 1);
    const sb = (await sandboxesOf(r.run.id)).find((s) => s.sliceId === s1.id)!;
    await deps.db.update(sandboxes).set({ restarts: 2, lastSeenAt: deps.clock.now(), status: 'running' }).where(eq(sandboxes.id, sb.id));
    deps.fakes.sandboxes.lose(sb.providerSandboxId!);
    advance(3 * MIN);
    await watchdog(deps);
    expect((await sliceOf(r.run.id, 1)).state).toBe('failed');
    const run = await runOf(r.run.id);
    expect(['opening_prs', 'partial']).toContain(run.status);
    expect(run.endKind).toBe('ours');
  });

  it('a kill-run leaves no sandbox and no job: one no_worker alert and a replacement', async () => {
    const r = await slicedRun(1);
    await report(r.run.id);
    const dev = Fastify();
    await dev.register(devRoutes, { deps });
    const res = await dev.inject({
      method: 'POST',
      url: '/_gx/kill-run',
      payload: { runId: r.run.id },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((await sandboxesOf(r.run.id)).every((s) => s.status === 'destroyed')).toBe(true);

    advance(MIN);
    const first = await alertsDuring(r.run.id, () => watchdog(deps));
    expect(first).toEqual(['no_worker']);
    await runJobsUntilIdle(deps, { only: ['create_sandbox', 'destroy_sandbox'] });
    const rows = await sandboxesOf(r.run.id);
    expect(rows.filter((s) => s.status === 'creating' || s.status === 'running')).toHaveLength(1);
    expect(rows.at(-1)!.generation).toBe(2);
    // Running again with the replacement alive changes nothing.
    advance(MIN);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
  });

  it('destroys a leftover sandbox of an ended run', async () => {
    const r = await deadlineRun(deps, 'failed');
    const { sandbox } = await seedSandbox(deps, r.run.id, { status: 'running' });
    deps.fakes.sandboxes.sandboxes.set(sandbox.providerSandboxId!, {
      providerId: sandbox.providerSandboxId!,
      state: 'running',
      spec: { runId: r.run.id, generation: 1, env: {}, allowOut: [], maxLifetimeSeconds: 1, resources: SIZE },
    });
    await watchdog(deps);
    const [row] = await sandboxesOf(r.run.id);
    expect(row!.status).toBe('destroyed');
    expect(deps.fakes.sandboxes.sandboxes.has(sandbox.providerSandboxId!)).toBe(false);
  });

  it('ends opening_prs after 6 hours as ours, refunded', async () => {
    const r = await deadlineRun(deps, 'opening_prs');
    await deps.db
      .update(runs)
      .set({ stepStartedAt: deps.clock.now() })
      .where(eq(runs.id, r.run.id));
    await seedSandbox(deps, r.run.id, { status: 'paused' });
    advance(5 * 60 * MIN);
    await watchdog(deps);
    expect((await runOf(r.run.id)).status).toBe('opening_prs');
    advance(61 * MIN);
    const alerts = await alertsDuring(r.run.id, () => watchdog(deps));
    expect(alerts).toEqual(['opening_prs_deadline', 'run_failed']);
    expect((await runOf(r.run.id)).status).toBe('failed');
  });

  it('a demo sandbox past 40 minutes trips step_deadline (job demo) and its demo is retried once, then skipped', async () => {
    const r = await slicedRun(1, 1);
    const slice = await sliceOf(r.run.id, 1);
    // Slice 1 passed and is bundled; no slice is left to build: its PR waits for its demo.
    await deps.db.update(slices).set({ state: 'passed' }).where(eq(slices.id, slice.id));
    await deps.db
      .update(sliceRepos)
      .set({ bundleKey: 'runs/x/bundles/s1.bundle', publishState: 'pending' })
      .where(eq(sliceRepos.sliceId, slice.id));
    await deps.db
      .update(sandboxes)
      .set({ status: 'destroyed', destroyedAt: deps.clock.now() })
      .where(eq(sandboxes.runId, r.run.id));
    await deps.db
      .update(runs)
      .set({ status: 'opening_prs', stepStartedAt: deps.clock.now() })
      .where(eq(runs.id, r.run.id));
    await withTx(deps.db, (tx) => scheduleDemo(tx, deps, r.run.id, slice.id, { generation: 1, attempt: 1 }));
    await runJobsUntilIdle(deps, { only: ['create_sandbox'] });
    const demoBoxes = async () =>
      (await sandboxesOf(r.run.id)).filter((x) => x.job === 'demo');
    expect(await demoBoxes()).toHaveLength(1);
    /** The demo sandboxes keep reporting: only their deadline can trip. */
    const heartbeat = () =>
      deps.db
        .update(sandboxes)
        .set({ lastSeenAt: deps.clock.now(), status: 'running' })
        .where(and(eq(sandboxes.runId, r.run.id), eq(sandboxes.job, 'demo'), eq(sandboxes.status, 'creating')))
        .then(() =>
          deps.db
            .update(sandboxes)
            .set({ lastSeenAt: deps.clock.now() })
            .where(and(eq(sandboxes.runId, r.run.id), eq(sandboxes.job, 'demo'))),
        );
    const alerts = async () => {
      const spy = vi.spyOn(deps.logger, 'error');
      try {
        await watchdog(deps);
        return spy.mock.calls
          .map(([o]) => o as { event?: string; check?: string; runId?: string; job?: string; step?: string })
          .filter((o) => o.event === 'ops_alert' && o.runId === r.run.id)
          .map(({ check, job, step }) => ({ check, job, step }));
      } finally {
        spy.mockRestore();
      }
    };

    for (let m = 0; m < 39; m++) {
      advance(MIN);
      await heartbeat();
      expect(await alerts()).toEqual([]);
    }
    advance(2 * MIN);
    await heartbeat();
    expect(await alerts()).toEqual([{ check: 'step_deadline', job: 'demo', step: 'demo' }]);
    // The attempt failed: the sandbox is destroyed, a second demo sandbox comes, no PR yet.
    await runJobsUntilIdle(deps, { only: ['create_sandbox', 'destroy_sandbox'] });
    expect((await demoBoxes()).map((x) => [x.generation, x.destroyedAt !== null])).toEqual([
      [1, true],
      [2, false],
    ]);
    expect((await sliceOf(r.run.id, 1)).demo).toBeNull();
    // Checking again alerts nothing more for the first one.
    await heartbeat();
    expect(await alerts()).toEqual([]);

    // The second one runs out too: "No demo" with why, and the run's PR goes out.
    advance(41 * MIN);
    await heartbeat();
    expect(await alerts()).toEqual([{ check: 'step_deadline', job: 'demo', step: 'demo' }]);
    expect((await sliceOf(r.run.id, 1)).demo).toMatchObject({
      status: 'skipped',
      reason: 'timeout',
      detail: 'The demo took longer than 40 minutes.',
    });
    const { rows } = await deps.pool.query<{ key: string }>(
      `select key from graphile_worker.jobs where task_identifier = 'publish_slice' and key like $1`,
      [`%${r.run.id}%`],
    );
    expect(rows.map((x) => x.key)).toEqual([`publish_slice:${r.run.id}:1`]);
    expect((await runOf(r.run.id)).status).toBe('opening_prs');
  });
});

describe('the 48 h sandbox lifetime (lock 1)', () => {
  const LIFETIME_MS = SANDBOX_MAX_LIFETIME_SECONDS * 1000;

  /** A main sandbox of a `status` run, known to the fake provider. */
  async function mainSandbox(
    status: (typeof runs.$inferInsert)['status'] = 'running',
    opts: Parameters<typeof seedSandbox>[2] = {},
  ) {
    const r = await deadlineRun(deps, status);
    const { sandbox } = await seedSandbox(deps, r.run.id, { status: 'running', ...opts });
    deps.fakes.sandboxes.sandboxes.set(sandbox.providerSandboxId!, {
      providerId: sandbox.providerSandboxId!,
      state: 'running',
      spec: { runId: r.run.id, generation: 1, env: {}, allowOut: [], maxLifetimeSeconds: SANDBOX_MAX_LIFETIME_SECONDS, resources: SIZE },
    });
    return { r, sandbox };
  }

  /** Moves the clock by `ms`; the run's sandboxes reported just now, so no other check trips. */
  async function age(runId: string, ms: number) {
    advance(ms);
    await deps.db
      .update(sandboxes)
      .set({ lastSeenAt: deps.clock.now() })
      .where(eq(sandboxes.runId, runId));
    await deps.db
      .update(runs)
      .set({ stepStartedAt: deps.clock.now() })
      .where(eq(runs.id, runId));
  }

  it('destroys a main sandbox older than 48 h with reason lifetime, one alert, and the run recovers', async () => {
    const { r, sandbox } = await mainSandbox();
    await age(r.run.id, LIFETIME_MS + MIN);
    const info = vi.spyOn(deps.logger, 'info');
    try {
      expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual(['lifetime']);
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: r.run.id,
          sandboxId: sandbox.id,
          generation: 1,
          job: 'main',
          sliceId: null,
          providerId: sandbox.providerSandboxId,
          reason: 'lifetime',
        }),
        'sandbox destroyed',
      );
      // The recovery's destroy job finds it destroyed: one `sandbox destroyed` line in all.
      await runJobsUntilIdle(deps, { only: ['destroy_sandbox'] });
      expect(
        info.mock.calls.filter(
          ([o, msg]) =>
            msg === 'sandbox destroyed' && (o as { sandboxId?: string }).sandboxId === sandbox.id,
        ),
      ).toHaveLength(1);
    } finally {
      info.mockRestore();
    }
    const [row] = await sandboxesOf(r.run.id);
    expect(row!.status).toBe('destroyed');
    expect(row!.destroyReason).toBe('lifetime');
    expect(deps.fakes.sandboxes.sandboxes.has(sandbox.providerSandboxId!)).toBe(false);
    const run = await runOf(r.run.id);
    expect(run.status).toBe('recovering');
    expect(run.recoveryCount).toBe(1);
    // The next generation is queued, and the queued destroy job keeps the reason.
    await runJobsUntilIdle(deps, { only: ['create_sandbox', 'destroy_sandbox'] });
    const rows = await sandboxesOf(r.run.id);
    expect(rows.map((s) => s.generation)).toEqual([1, 2]);
    expect(rows[0]!.destroyReason).toBe('lifetime');
    // Checking again alerts nothing.
    expect(await alertsDuring(r.run.id, () => checkLifetime(deps))).toEqual([]);
  });

  it('a slice sandbox older than 48 h is replaced through replaceSandbox', async () => {
    const r = await slicedRun(1);
    await report(r.run.id);
    await age(r.run.id, LIFETIME_MS + MIN);
    const [old] = await sandboxesOf(r.run.id);
    expect(old!.job).toBe('slice');
    expect(await alertsDuring(r.run.id, () => checkLifetime(deps))).toEqual(['lifetime']);
    const [row] = await sandboxesOf(r.run.id);
    expect(row!.status).toBe('destroyed');
    expect(row!.destroyReason).toBe('lifetime');
    expect((await sliceOf(r.run.id, 1)).state).toBe('recovering');
    expect((await runOf(r.run.id)).status).toBe('running');
    await runJobsUntilIdle(deps, { only: ['create_sandbox', 'destroy_sandbox'] });
    const rows = await sandboxesOf(r.run.id);
    expect(rows.map((s) => s.generation)).toEqual([1, 2]);
    expect(rows[0]!.destroyReason).toBe('lifetime');
    expect(rows[1]!.restarts).toBe(1);
  });

  it('leaves a sandbox just under 48 h old alone', async () => {
    const { r, sandbox } = await mainSandbox();
    await age(r.run.id, LIFETIME_MS - MIN);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
    const [row] = await sandboxesOf(r.run.id);
    expect(row!.status).toBe('running');
    expect(row!.destroyReason).toBeNull();
    expect(deps.fakes.sandboxes.sandboxes.has(sandbox.providerSandboxId!)).toBe(true);
    expect((await runOf(r.run.id)).status).toBe('running');
  });

  it('destroys a paused sandbox past 48 h and recovers the run the same way', async () => {
    const { r } = await mainSandbox('waiting_for_you', { status: 'paused' });
    await age(r.run.id, LIFETIME_MS + MIN);
    expect(await alertsDuring(r.run.id, () => checkLifetime(deps))).toEqual(['lifetime']);
    const [row] = await sandboxesOf(r.run.id);
    expect(row!.status).toBe('destroyed');
    expect(row!.destroyReason).toBe('lifetime');
    expect((await runOf(r.run.id)).status).toBe('recovering');
  });

  it('at MAX_RECOVERIES the run fails as ours', async () => {
    const { r } = await mainSandbox('running', { restarts: deps.config.MAX_RECOVERIES });
    await age(r.run.id, LIFETIME_MS + MIN);
    expect(await alertsDuring(r.run.id, () => checkLifetime(deps))).toContain('lifetime');
    const run = await runOf(r.run.id);
    expect(run.status).toBe('failed');
    expect(run.endKind).toBe('ours');
    const [row] = await sandboxesOf(r.run.id);
    expect(row!.status).toBe('destroyed');
    expect(row!.destroyReason).toBe('lifetime');
  });
});

describe('the login relay check (R6)', () => {
  /** A Claude subscription run past planning: its main sandbox (the relay) and one slice sandbox. */
  async function relayRun() {
    const r = await deadlineRun(deps, 'running');
    await deps.db
      .update(runs)
      .set({ accessMode: 'subscription', provider: 'claude', stepStartedAt: deps.clock.now() })
      .where(eq(runs.id, r.run.id));
    const [slice] = await deps.db
      .insert(slices)
      .values({ runId: r.run.id, seq: 1, title: 'S1', summary: 'slice 1', state: 'running' })
      .returning();
    const main = await seedSandbox(deps, r.run.id, { status: 'running' });
    const box = await seedSandbox(deps, r.run.id, {
      status: 'running',
      job: 'slice',
      sliceId: slice!.id,
    });
    for (const s of [main.sandbox, box.sandbox])
      deps.fakes.sandboxes.sandboxes.set(s.providerSandboxId!, {
        providerId: s.providerSandboxId!,
        state: 'running',
        spec: { runId: r.run.id, generation: 1, env: {}, allowOut: [], maxLifetimeSeconds: 1, resources: SIZE },
      });
    return { ...r, main: main.sandbox, slice: box.sandbox };
  }

  /** Every sandbox of the run reported just now: only the relay check can trip. */
  const fresh = (runId: string) =>
    deps.db.update(sandboxes).set({ lastSeenAt: deps.clock.now() }).where(eq(sandboxes.runId, runId));

  afterEach(() => vi.restoreAllMocks());

  it('2 failed probes in a row: one relay_down alert, the run recovering, a new main sandbox and the slices paused', async () => {
    const r = await relayRun();
    const probe = vi
      .spyOn(deps.relay, 'probe')
      .mockImplementation(async (id) => id !== r.run.id);
    await fresh(r.run.id);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
    expect((await runOf(r.run.id)).relayFailures).toBe(1);
    expect((await runOf(r.run.id)).status).toBe('running');

    advance(MIN);
    await fresh(r.run.id);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual(['relay_down']);
    expect(probe).toHaveBeenCalledWith(r.run.id, 10_000);
    const run = await runOf(r.run.id);
    expect(run.status).toBe('recovering');
    expect(run.resumeStatus).toBe('running');
    expect(run.relayFailures).toBe(0);

    await runJobsUntilIdle(deps, { only: ['create_sandbox', 'pause_sandbox'] });
    const rows = await sandboxesOf(r.run.id);
    const mains = rows.filter((s) => s.job === 'main');
    expect(mains.map((s) => [s.generation, s.status])).toEqual([
      [1, 'lost'],
      [2, 'creating'],
    ]);
    expect(rows.find((s) => s.id === r.slice.id)!.status).toBe('paused');
    expect(deps.fakes.sandboxes.sandboxes.get(r.slice.providerSandboxId!)!.state).toBe('paused');

    // Checking again alerts nothing: the run isn't running and the lost sandbox isn't checked.
    advance(MIN);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);

    // Signed in again: the slices go on.
    await deps.db.update(runs).set({ status: 'running' }).where(eq(runs.id, r.run.id));
    await withTx(deps.db, (tx) => resumeSliceSandboxes(tx, deps, r.run.id));
    await runJobsUntilIdle(deps, { only: ['resume_sandbox'] });
    const slice = (await sandboxesOf(r.run.id)).find((s) => s.id === r.slice.id)!;
    expect(slice.status).toBe('running');
    expect(deps.fakes.sandboxes.sandboxes.get(r.slice.providerSandboxId!)!.state).toBe('running');
  });

  it('no main sandbox left to replace: a new one starts for the relay, and the demo stops without counting an attempt', async () => {
    const r = await relayRun();
    await deps.db
      .update(runs)
      .set({ status: 'opening_prs', checkpointRef: 'checkpoints/run.tar.zst', checkpointPhase: 'running' })
      .where(eq(runs.id, r.run.id));
    await deps.db
      .update(slices)
      .set({ state: 'passed' })
      .where(eq(slices.runId, r.run.id));
    // The main sandbox went earlier (the GitHub hold), and a demo sandbox is up without Claude.
    await deps.db
      .update(sandboxes)
      .set({ status: 'destroyed', destroyedAt: deps.clock.now() })
      .where(eq(sandboxes.id, r.main.id));
    await deps.db
      .update(sandboxes)
      .set({ job: 'demo' })
      .where(eq(sandboxes.id, r.slice.id));
    vi.spyOn(deps.relay, 'probe').mockImplementation(async (id) => id !== r.run.id);
    await fresh(r.run.id);
    await watchdog(deps);
    advance(MIN);
    await fresh(r.run.id);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual(['relay_down']);

    const run = await runOf(r.run.id);
    expect(run.status).toBe('recovering');
    expect(run.relayRestartTo).toBe('opening_prs');
    await runJobsUntilIdle(deps, { only: ['create_sandbox', 'destroy_sandbox'] });
    const rows = await sandboxesOf(r.run.id);
    expect(rows.find((s) => s.id === r.slice.id)!.destroyedAt).not.toBeNull();
    expect(rows.filter((s) => s.job === 'main').map((s) => s.generation)).toEqual([1, 2]);
  });

  it('1 failure then a success: no alert, and the count starts over', async () => {
    const r = await relayRun();
    let calls = 0;
    // Other runs' relays answer; this one fails only its first probe.
    vi.spyOn(deps.relay, 'probe').mockImplementation(async (id) =>
      id === r.run.id ? ++calls > 1 : true,
    );
    await fresh(r.run.id);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
    expect((await runOf(r.run.id)).relayFailures).toBe(1);
    advance(MIN);
    await fresh(r.run.id);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
    expect((await runOf(r.run.id)).relayFailures).toBe(0);
    expect((await runOf(r.run.id)).status).toBe('running');
    expect(calls).toBe(2);
  });

  it('probes no API key run', async () => {
    const r = await relayRun();
    await deps.db.update(runs).set({ accessMode: 'api_key' }).where(eq(runs.id, r.run.id));
    const probe = vi.spyOn(deps.relay, 'probe').mockResolvedValue(true);
    await fresh(r.run.id);
    await watchdog(deps);
    expect(probe.mock.calls.map(([id]) => id)).not.toContain(r.run.id);
  });
});

describe('the lost slice check (slice_no_worker)', () => {
  afterEach(() => vi.restoreAllMocks());

  /**
   * A Claude subscription run in `running` (its main sandbox the login relay, alive), slice 3
   * `running` with task 5 `running`, and slice 3's sandbox destroyed `agoMs` ago with no job queued.
   */
  async function lostSlice(agoMs: number, restarts = 0) {
    const r = await deadlineRun(deps, 'running');
    await deps.db
      .update(runs)
      .set({ accessMode: 'subscription', provider: 'claude', stepStartedAt: deps.clock.now() })
      .where(eq(runs.id, r.run.id));
    const [slice] = await deps.db
      .insert(slices)
      .values({ runId: r.run.id, seq: 3, title: 'S3', summary: 'slice 3', state: 'running' })
      .returning();
    const task = await r.addTask({
      seq: 5,
      engineTaskId: 't5',
      sliceId: slice!.id,
      state: 'running',
      startedAt: deps.clock.now(),
    });
    const main = await seedSandbox(deps, r.run.id, { status: 'running', generation: 2 });
    deps.fakes.sandboxes.sandboxes.set(main.sandbox.providerSandboxId!, {
      providerId: main.sandbox.providerSandboxId!,
      state: 'running',
      spec: { runId: r.run.id, generation: 2, env: {}, allowOut: [], maxLifetimeSeconds: 1, resources: SIZE },
    });
    const box = await seedSandbox(deps, r.run.id, {
      status: 'destroyed',
      job: 'slice',
      sliceId: slice!.id,
      restarts,
    });
    await deps.db
      .update(sandboxes)
      .set({ destroyedAt: new Date(deps.clock.now().getTime() - agoMs), destroyReason: 'orphan_sweep' })
      .where(eq(sandboxes.id, box.sandbox.id));
    await fresh(r.run.id);
    return { ...r, slice: slice!, task, main: main.sandbox, box: box.sandbox };
  }

  /** The main sandbox reported just now: only the slice check can act. */
  const fresh = (runId: string) =>
    deps.db
      .update(sandboxes)
      .set({ lastSeenAt: deps.clock.now() })
      .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'main')));

  const createJobs = async (runId: string) =>
    (
      await deps.pool.query<{ key: string }>(
        `select key from graphile_worker.jobs where task_identifier = 'create_sandbox' and key like $1`,
        [`%${runId}%`],
      )
    ).rows.map((x) => x.key);

  it('a slice sandbox gone for 3 minutes is replaced from its checkpoint, with one alert', async () => {
    const r = await lostSlice(3 * MIN);
    const warn = vi.spyOn(deps.logger, 'warn');
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual(['slice_no_worker']);
    expect(
      warn.mock.calls.some(
        ([o, msg]) =>
          msg === 'slice lost its sandbox' &&
          (o as { sandboxId?: string; destroyReason?: string }).sandboxId === r.box.id &&
          (o as { destroyReason?: string }).destroyReason === 'orphan_sweep',
      ),
    ).toBe(true);

    const [box] = await deps.db.select().from(sandboxes).where(eq(sandboxes.id, r.box.id));
    expect(box!.status).toBe('lost');
    const lost = await deps.db
      .select()
      .from(runEvents)
      .where(and(eq(runEvents.runId, r.run.id), eq(runEvents.type, 'sandbox.lost')));
    expect(lost.map((e) => e.data)).toEqual([
      { generation: 1, job: 'slice', sliceSeq: 3, reason: 'no_worker' },
    ]);
    const [task] = await deps.db.select().from(tasks).where(eq(tasks.id, r.task.id));
    expect(task).toMatchObject({ state: 'not_started', attempt: r.task.attempt + 1 });
    expect((await sliceOf(r.run.id, 3)).state).toBe('recovering');
    expect(await createJobs(r.run.id)).toEqual([
      `create_sandbox:${r.run.id}:slice:${r.slice.id}:2`,
    ]);
    // The main sandbox (the login relay) is untouched.
    const [main] = await deps.db.select().from(sandboxes).where(eq(sandboxes.id, r.main.id));
    expect(main!.status).toBe('running');

    // A second round: the replacement is queued, nothing more. Its row is in (`creating`, granted
    // at once), so the relay check probes the run: the main sandbox's relay answers.
    vi.spyOn(deps.relay, 'probe').mockResolvedValue(true);
    advance(MIN);
    await fresh(r.run.id);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
    expect(await createJobs(r.run.id)).toHaveLength(1);
  });

  it('a sandbox gone for 1 minute is left alone', async () => {
    const r = await lostSlice(MIN);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
    expect((await sliceOf(r.run.id, 3)).state).toBe('running');
    const [box] = await deps.db.select().from(sandboxes).where(eq(sandboxes.id, r.box.id));
    expect(box!.status).toBe('destroyed');
    expect(await createJobs(r.run.id)).toEqual([]);
  });

  it('a queued create_sandbox for the slice means someone is on it', async () => {
    const r = await lostSlice(3 * MIN);
    await withTx(deps.db, (tx) =>
      deps.jobs.add(
        tx,
        'create_sandbox',
        { runId: r.run.id, generation: 2, job: 'slice', sliceId: r.slice.id },
        { jobKey: `create_sandbox:${r.run.id}:slice:${r.slice.id}:2` },
      ),
    );
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
    expect((await sliceOf(r.run.id, 3)).state).toBe('running');
    const [box] = await deps.db.select().from(sandboxes).where(eq(sandboxes.id, r.box.id));
    expect(box!.status).toBe('destroyed');
  });

  it('a sandbox request for the slice waiting for a slot means someone is on it', async () => {
    const r = await lostSlice(3 * MIN);
    const undo = capFull();
    try {
      await waitingRequest(r.run.id, { generation: 2, job: 'slice', sliceId: r.slice.id });
      // Past the grace (and short of the queue alert): the slice waits for its slot, nothing is lost.
      advance(10 * MIN);
      await fresh(r.run.id);
      expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
      expect((await sliceOf(r.run.id, 3)).state).toBe('running');
      expect(await createJobs(r.run.id)).toEqual([]);
    } finally {
      undo();
    }
  });

  it('after MAX_RECOVERIES replacements the slice fails', async () => {
    const r = await lostSlice(3 * MIN, deps.config.MAX_RECOVERIES);
    // Its only slice failed: the run fails as ours too.
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([
      'slice_no_worker',
      'run_failed',
    ]);
    expect((await sliceOf(r.run.id, 3)).state).toBe('failed');
    expect(await createJobs(r.run.id)).toEqual([]);
  });
});

describe('no_worker and dead or failed jobs (R4.3)', () => {
  /** A `planning` run with no live sandbox and one `create_sandbox` job; `state` shapes the job. */
  async function runWithJob(state: 'pending' | 'failed' | 'dead' | 'alive') {
    const r = await deadlineRun(deps, 'planning');
    // Its main sandbox is gone (a kill-run): a replacement comes from the checkpoint.
    await seedSandbox(deps, r.run.id, { status: 'destroyed' });
    const key = `create_sandbox:${r.run.id}:main:2`;
    await deps.jobs.add(
      deps.db,
      'create_sandbox',
      { runId: r.run.id, generation: 2, job: 'main' },
      { jobKey: key },
    );
    const worker = `worker-${state}-${r.run.id}`;
    if (state === 'failed')
      await deps.pool.query(
        `update graphile_worker._private_jobs set attempts = max_attempts where key = $1`,
        [key],
      );
    if (state === 'dead' || state === 'alive') {
      const at = new Date(deps.clock.now().getTime() - (state === 'dead' ? 3 * MIN : 30_000));
      await deps.db
        .insert(workerInstances)
        .values({ workerId: worker, startedAt: at, heartbeatAt: at });
      await deps.pool.query(
        `update graphile_worker._private_jobs set locked_by = $2, locked_at = now() where key = $1`,
        [key, worker],
      );
    }
    return r;
  }

  it('a run whose only job is permanently failed is recovered', async () => {
    const r = await runWithJob('failed');
    expect(await alertsDuring(r.run.id, () => checkNoWorker(deps))).toEqual(['no_worker']);
    expect((await runOf(r.run.id)).status).toBe('recovering');
  });

  it('a run whose only job is locked by a dead worker is recovered', async () => {
    const r = await runWithJob('dead');
    expect(await alertsDuring(r.run.id, () => checkNoWorker(deps))).toEqual(['no_worker']);
    expect((await runOf(r.run.id)).status).toBe('recovering');
  });

  it('a sandbox request waiting for a slot means someone is working', async () => {
    const undo = capFull();
    try {
      const r = await deadlineRun(deps, 'planning');
      await deps.db
        .update(runs)
        .set({ stepStartedAt: deps.clock.now() })
        .where(eq(runs.id, r.run.id));
      await seedSandbox(deps, r.run.id, { status: 'destroyed' });
      await waitingRequest(r.run.id, { generation: 2 });
      // Short of the queue alert (15 minutes).
      advance(10 * MIN);
      expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
      expect((await runOf(r.run.id)).status).toBe('planning');
    } finally {
      undo();
    }
  });

  it('a recovering run whose replacement waits for a slot keeps recovering past 20 minutes (F1)', async () => {
    const undo = capFull();
    try {
      const r = await deadlineRun(deps, 'recovering');
      await deps.db
        .update(runs)
        .set({ stepStartedAt: deps.clock.now() })
        .where(eq(runs.id, r.run.id));
      await seedSandbox(deps, r.run.id, { status: 'lost' });
      const req = await waitingRequest(r.run.id, { generation: 2 });
      advance(30 * MIN);
      const alerts = await alertsDuring(r.run.id, () => watchdog(deps));
      expect(alerts).not.toContain('step_deadline');
      expect((await runOf(r.run.id)).status).toBe('recovering');

      // Granted 30 minutes later: the step's clock counts on from where it was (0 minutes).
      undo();
      deps.config.MAX_SANDBOXES = 0;
      await deps.db
        .update(sandboxRequests)
        .set({ priority: 0 })
        .where(eq(sandboxRequests.id, req.id));
      await withTx(deps.db, (tx) => admit(tx, deps));
      expect((await runOf(r.run.id)).stepStartedAt).toEqual(deps.clock.now());
    } finally {
      undo();
    }
  });

  it('a pending unlocked job, or one locked by a live worker, means someone is working', async () => {
    const pending = await runWithJob('pending');
    expect(await alertsDuring(pending.run.id, () => checkNoWorker(deps))).toEqual([]);
    const alive = await runWithJob('alive');
    expect(await alertsDuring(alive.run.id, () => checkNoWorker(deps))).toEqual([]);
    expect((await runOf(alive.run.id)).status).toBe('planning');
  });
});

describe('the long-task warning', () => {
  afterEach(() => vi.restoreAllMocks());

  /** `task_long_running` warnings for `runId` while `fn` runs. */
  async function warningsDuring(runId: string, fn: () => Promise<void>) {
    const spy = vi.spyOn(deps.logger, 'warn');
    try {
      await fn();
      return spy.mock.calls
        .map(([o]) => o as { event?: string; runId?: string; taskId?: string; minutes?: number })
        .filter((o) => o.event === 'task_long_running' && o.runId === runId);
    } finally {
      spy.mockRestore();
    }
  }

  /** A `running` run whose live main sandbox reported just now, with one task running for `minutes`. */
  async function longTask(minutes: number) {
    const r = await deadlineRun(deps, 'running');
    const task = await r.addTask({
      state: 'running',
      startedAt: new Date(deps.clock.now().getTime() - minutes * MIN),
    });
    const { sandbox } = await seedSandbox(deps, r.run.id, { status: 'running' });
    deps.fakes.sandboxes.sandboxes.set(sandbox.providerSandboxId!, {
      providerId: sandbox.providerSandboxId!,
      state: 'running',
      spec: { runId: r.run.id, generation: 1, env: {}, allowOut: [], maxLifetimeSeconds: 1, resources: SIZE },
    });
    await deps.db
      .update(sandboxes)
      .set({ lastSeenAt: deps.clock.now() })
      .where(eq(sandboxes.id, sandbox.id));
    return { ...r, task };
  }

  it('a task running for 121 minutes warns once and is not stopped', async () => {
    const r = await longTask(121);
    const first = await warningsDuring(r.run.id, () => watchdog(deps));
    expect(first).toEqual([
      expect.objectContaining({ taskId: r.task.id, minutes: 121, state: 'running' }),
    ]);
    const second = await warningsDuring(r.run.id, () => watchdog(deps));
    expect(second).toEqual([]);
    const [task] = await deps.db.select().from(tasks).where(eq(tasks.id, r.task.id));
    expect(task!.state).toBe('running');
    expect(task!.longWarnedAt).not.toBeNull();
  });

  it('a retry that clears started_at lets the next attempt warn again', async () => {
    const r = await longTask(121);
    expect(await warningsDuring(r.run.id, () => watchdog(deps))).toHaveLength(1);
    // What a retry does (replaceSandbox, recoverRun): the attempt starts over.
    await deps.db
      .update(tasks)
      .set({ state: 'not_started', startedAt: null, longWarnedAt: null })
      .where(eq(tasks.id, r.task.id));
    await deps.db
      .update(tasks)
      .set({ state: 'running', startedAt: deps.clock.now() })
      .where(eq(tasks.id, r.task.id));
    advance(121 * MIN);
    expect(await warningsDuring(r.run.id, () => warnLongTasks(deps))).toHaveLength(1);
  });

  it('a task running for 119 minutes writes nothing', async () => {
    const r = await longTask(119);
    expect(await warningsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
  });
});

describe('the boot grace (BOOT_GRACE_SECONDS)', () => {
  const grace = { bootedAt: new Date(0), seconds: 0 };
  beforeEach(() => {
    grace.bootedAt = deps.bootedAt;
    grace.seconds = deps.config.BOOT_GRACE_SECONDS;
  });
  afterEach(() => {
    deps.bootedAt = grace.bootedAt;
    deps.config.BOOT_GRACE_SECONDS = grace.seconds;
    vi.restoreAllMocks();
  });

  /** A `running` run whose main sandbox was created (and, unless `hello` is false, last seen) `agoMs` before now. */
  async function quietRun(agoMs: number, opts: { hello?: boolean; exited?: boolean } = {}) {
    const r = await deadlineRun(deps, 'running');
    await deps.db
      .update(runs)
      .set({ stepStartedAt: deps.clock.now() })
      .where(eq(runs.id, r.run.id));
    const { sandbox } = await seedSandbox(deps, r.run.id, {
      status: opts.hello === false ? 'creating' : 'running',
    });
    if (!opts.exited)
      deps.fakes.sandboxes.sandboxes.set(sandbox.providerSandboxId!, {
        providerId: sandbox.providerSandboxId!,
        state: 'running',
        spec: { runId: r.run.id, generation: 1, env: {}, allowOut: [], maxLifetimeSeconds: 1, resources: SIZE },
      });
    const at = new Date(deps.clock.now().getTime() - agoMs);
    await deps.db
      .update(sandboxes)
      .set({ createdAt: at, lastSeenAt: opts.hello === false ? null : at })
      .where(eq(sandboxes.id, sandbox.id));
    return { ...r, sandbox };
  }

  /** A `running` sliced run whose slice sandbox was destroyed 10 minutes ago, with no job queued. */
  async function lostSliceRun() {
    const r = await deadlineRun(deps, 'running');
    await deps.db
      .update(runs)
      .set({ accessMode: 'subscription', provider: 'claude', stepStartedAt: deps.clock.now() })
      .where(eq(runs.id, r.run.id));
    const [slice] = await deps.db
      .insert(slices)
      .values({ runId: r.run.id, seq: 1, title: 'S1', summary: 'slice 1', state: 'running' })
      .returning();
    const main = await seedSandbox(deps, r.run.id, { status: 'running', generation: 2 });
    deps.fakes.sandboxes.sandboxes.set(main.sandbox.providerSandboxId!, {
      providerId: main.sandbox.providerSandboxId!,
      state: 'running',
      spec: { runId: r.run.id, generation: 2, env: {}, allowOut: [], maxLifetimeSeconds: 1, resources: SIZE },
    });
    await deps.db
      .update(sandboxes)
      .set({ lastSeenAt: deps.clock.now() })
      .where(eq(sandboxes.id, main.sandbox.id));
    const box = await seedSandbox(deps, r.run.id, {
      status: 'destroyed',
      job: 'slice',
      sliceId: slice!.id,
    });
    await deps.db
      .update(sandboxes)
      .set({ destroyedAt: new Date(deps.clock.now().getTime() - 10 * MIN) })
      .where(eq(sandboxes.id, box.sandbox.id));
    return r;
  }

  it('inside the grace, a silent, an exited and a never-hello sandbox, a run and a slice with no worker trip nothing', async () => {
    const silent = await quietRun(10 * MIN);
    const exited = await quietRun(10 * MIN, { exited: true });
    const noHello = await quietRun(10 * MIN, { hello: false });
    const noWorker = await deadlineRun(deps, 'running');
    await deps.db
      .update(runs)
      .set({ stepStartedAt: deps.clock.now() })
      .where(eq(runs.id, noWorker.run.id));
    const lostSlice = await lostSliceRun();
    const ids = [silent, exited, noHello, noWorker, lostSlice].map((r) => r.run.id);
    // The server comes back up now, and the watchdog runs 170 s later.
    deps.bootedAt = deps.clock.now();
    advance(170_000);

    const spy = vi.spyOn(deps.logger, 'error');
    const state = vi.spyOn(deps.sandboxes, 'state');
    await watchdog(deps);
    const alerts = spy.mock.calls
      .map(([o]) => o as { event?: string; runId?: string })
      .filter((o) => o.event === 'ops_alert' && ids.includes(o.runId ?? ''));
    expect(alerts).toEqual([]);
    // The provider isn't asked during the grace.
    expect(state).not.toHaveBeenCalled();
    for (const id of ids) expect((await runOf(id)).status).toBe('running');
    for (const r of [silent, exited, noHello])
      expect((await sandboxesOf(r.run.id)).map((s) => s.status)).toEqual([
        r === noHello ? 'creating' : 'running',
      ]);
    expect((await sliceOf(lostSlice.run.id, 1)).state).toBe('running');
    const jobs = await deps.pool.query(
      `select 1 from graphile_worker.jobs where key like any($1)`,
      [ids.map((id) => `%${id}%`)],
    );
    expect(jobs.rows).toEqual([]);

    // Once the grace is over, the sandboxes the provider says are gone and the runs nobody
    // works on are caught.
    advance(11_000);
    // The lost slice's main sandbox (the relay) heartbeated during the grace.
    await deps.db
      .update(sandboxes)
      .set({ lastSeenAt: deps.clock.now() })
      .where(and(eq(sandboxes.runId, lostSlice.run.id), eq(sandboxes.job, 'main')));
    const caught = vi.spyOn(deps.logger, 'error');
    await watchdog(deps);
    const checks = (runId: string) =>
      caught.mock.calls
        .map(([o]) => o as { event?: string; runId?: string; check?: string })
        .filter((o) => o.event === 'ops_alert' && o.runId === runId)
        .map((o) => o.check);
    expect(checks(exited.run.id)).toEqual(['exited']);
    expect(checks(noHello.run.id)).toEqual(['hello_timeout']);
    expect(checks(noWorker.run.id)[0]).toBe('no_worker');
    expect(checks(lostSlice.run.id)).toEqual(['slice_no_worker']);
    // Quiet for 181 s from boot: past DEAD_SANDBOX_AFTER_SECONDS (120).
    expect(checks(silent.run.id)).toEqual(['silent']);
  });

  it('inside the grace, a failed relay probe is not counted', async () => {
    const r = await deadlineRun(deps, 'running');
    await deps.db
      .update(runs)
      .set({ accessMode: 'subscription', provider: 'claude', stepStartedAt: deps.clock.now() })
      .where(eq(runs.id, r.run.id));
    const [slice] = await deps.db
      .insert(slices)
      .values({ runId: r.run.id, seq: 1, title: 'S1', summary: 'slice 1', state: 'running' })
      .returning();
    for (const opts of [{}, { job: 'slice' as const, sliceId: slice!.id }]) {
      const { sandbox } = await seedSandbox(deps, r.run.id, { status: 'running', ...opts });
      deps.fakes.sandboxes.sandboxes.set(sandbox.providerSandboxId!, {
        providerId: sandbox.providerSandboxId!,
        state: 'running',
        spec: { runId: r.run.id, generation: 1, env: {}, allowOut: [], maxLifetimeSeconds: 1, resources: SIZE },
      });
    }
    await deps.db
      .update(sandboxes)
      .set({ lastSeenAt: deps.clock.now() })
      .where(eq(sandboxes.runId, r.run.id));
    vi.spyOn(deps.relay, 'probe').mockImplementation(async (id) => id !== r.run.id);
    deps.bootedAt = deps.clock.now();
    for (let i = 0; i < 3; i++) {
      advance(30_000);
      await deps.db
        .update(sandboxes)
        .set({ lastSeenAt: deps.clock.now() })
        .where(eq(sandboxes.runId, r.run.id));
      expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
    }
    expect(await runOf(r.run.id)).toMatchObject({ status: 'running', relayFailures: 0 });
  });

  it('after the grace, quiet time counts from boot: a sandbox silent since before the downtime is replaced only once quiet for DEAD_SANDBOX_AFTER_SECONDS after boot', async () => {
    deps.config.BOOT_GRACE_SECONDS = 60;
    const r = await quietRun(10 * MIN);
    deps.bootedAt = deps.clock.now();

    // One second after the grace: quiet for 61 s since boot, under 120 s.
    advance(61_000);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
    expect((await runOf(r.run.id)).status).toBe('running');
    expect((await sandboxesOf(r.run.id)).map((s) => s.status)).toEqual(['running']);

    // Quiet for DEAD_SANDBOX_AFTER_SECONDS (+1 s) since boot: it is replaced.
    advance((deps.config.DEAD_SANDBOX_AFTER_SECONDS - 61 + 1) * 1000);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual(['silent']);
    expect((await runOf(r.run.id)).status).toBe('recovering');
  });

  it('after the grace, a sandbox that exited during the downtime is caught once it stays quiet a minute after boot', async () => {
    deps.config.BOOT_GRACE_SECONDS = 30;
    const r = await quietRun(10 * MIN, { exited: true });
    deps.bootedAt = deps.clock.now();
    advance(31_000);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
    advance(30_000);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual(['exited']);
  });
});

describe('a long sandbox queue (sandbox_queue_long)', () => {
  let undo: () => void;
  beforeEach(async () => {
    undo = capFull();
    // Only this test's requests wait.
    await deps.db
      .update(sandboxRequests)
      .set({ cancelledAt: deps.clock.now() })
      .where(and(isNull(sandboxRequests.grantedAt), isNull(sandboxRequests.cancelledAt)));
    await deps.db.update(sandboxRequests).set({ alertedAt: null });
  });
  afterEach(() => undo());

  it('one alert per hour while a request has waited more than 15 minutes', async () => {
    const r = await deadlineRun(deps, 'starting');
    await deps.db
      .update(runs)
      .set({ stepStartedAt: deps.clock.now() })
      .where(eq(runs.id, r.run.id));
    await waitingRequest(r.run.id, { generation: 1 });
    advance(14 * MIN);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
    advance(2 * MIN);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual(['sandbox_queue_long']);
    for (let i = 0; i < 5; i++) {
      advance(10 * MIN);
      expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
    }
    advance(10 * MIN);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual(['sandbox_queue_long']);
    advance(MIN);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).toEqual([]);
  });

  it('no alert once nothing waits', async () => {
    const r = await deadlineRun(deps, 'starting');
    const req = await waitingRequest(r.run.id, { generation: 1 });
    await deps.db
      .update(sandboxRequests)
      .set({ grantedAt: deps.clock.now() })
      .where(eq(sandboxRequests.id, req.id));
    advance(20 * MIN);
    expect(await alertsDuring(r.run.id, () => watchdog(deps))).not.toContain('sandbox_queue_long');
  });
});
