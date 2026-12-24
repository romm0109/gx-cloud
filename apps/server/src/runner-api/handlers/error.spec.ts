import {
  githubConnections,
  notifications,
  runs,
  sandboxes,
  slices,
} from '@graph-execution-cloud/db';
import { markRepoAccessLost } from '../../modules/prs/repo-access-lost.js';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { deadlineRun } from '../../../test/deadlines.js';
import { seedSandbox } from '../../../test/runs.js';
import { isHoursRefunded } from '../../../test/usage.js';
import { buildApp } from '../../app.js';
import { GITHUB_LOST_BEFORE_START } from './error.js';

let deps: TestDeps;
let app: FastifyInstance;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await deps?.close();
});
beforeEach(() => deps.clock.set(TEST_START_TIME));

async function started() {
  const seeded = await deadlineRun(deps, 'running');
  const { token, sandbox } = await seedSandbox(deps, seeded.run.id, {
    status: 'running',
  });
  return { ...seeded, token, sandbox };
}

async function sendError(
  token: string,
  event: { kind: 'ours' | 'user' | 'work'; step: string; cause: string },
) {
  const res = await app.inject({
    method: 'POST',
    url: '/runner/v1/events',
    headers: { authorization: `Bearer ${token}` },
    payload: { seq: 1, events: [{ type: 'error', ...event }] },
  });
  expect(res.statusCode, res.body).toBe(200);
}

const runOf = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const refunded = (runId: string) => isHoursRefunded(deps, runId);

describe('error event routing (R3)', () => {
  it('ours: recovers first, then fails refunded with a run_failed alert after the limit', async () => {
    const a = await started();
    await sendError(a.token, { kind: 'ours', step: 'plan', cause: 'boom' });
    expect(await runOf(a.run.id)).toMatchObject({
      status: 'recovering',
      recoveryCount: 1,
    });

    const b = await started();
    await deps.db
      .update(runs)
      .set({ recoveryCount: deps.config.MAX_RECOVERIES })
      .where(eq(runs.id, b.run.id));
    await deps.db
      .update(sandboxes)
      .set({ restarts: deps.config.MAX_RECOVERIES })
      .where(eq(sandboxes.runId, b.run.id));
    const spy = vi.spyOn(deps.logger, 'error');
    try {
      await sendError(b.token, { kind: 'ours', step: 'plan', cause: 'boom' });
      const checks = spy.mock.calls
        .map(([o]) => o as { event?: string; check?: string; runId?: string })
        .filter((o) => o.event === 'ops_alert' && o.runId === b.run.id)
        .map((o) => o.check);
      expect(checks).toContain('error_event');
      expect(checks).toContain('run_failed');
    } finally {
      spy.mockRestore();
    }
    expect(await runOf(b.run.id)).toMatchObject({
      status: 'failed',
      endReason: 'internal_error',
      endKind: 'ours',
      endCause: 'boom',
    });
    expect(await refunded(b.run.id)).toBe(true);
  });

  it('user: ends failed / setup_failed, refunded, with the message', async () => {
    const a = await started();
    await sendError(a.token, {
      kind: 'user',
      step: 'setup',
      cause: 'pnpm install failed',
    });
    expect(await runOf(a.run.id)).toMatchObject({
      status: 'failed',
      endReason: 'setup_failed',
      endKind: 'user',
      endCause: 'pnpm install failed',
      endDetail: expect.stringContaining('pnpm install failed'),
    });
    expect(await refunded(a.run.id)).toBe(true);
  });

  it('user: a failed setup names the command, its output and says the user was not charged', async () => {
    const a = await started();
    const cause = [
      'acme/app: `pnpm install` failed. Add `.gx/setup.json` with working commands.',
      'ERR_PNPM_NO_LOCKFILE',
      'exit 1',
    ].join('\n');
    await sendError(a.token, { kind: 'user', step: 'setup', cause });
    expect(await runOf(a.run.id)).toMatchObject({
      status: 'failed',
      endReason: 'setup_failed',
      endKind: 'user',
      endDetail:
        "Your repo doesn't install or build here: `pnpm install` failed. Add `.gx/setup.json` with working commands. You weren't charged.\nERR_PNPM_NO_LOCKFILE\nexit 1",
    });
    expect(await refunded(a.run.id)).toBe(true);
  });

  describe('a clone that failed because we lost access to GitHub or the repo (R4.5)', () => {
    /** The egress got a 404 for the repo while the sandbox cloned it. */
    const lose = (runId: string, repo: string) =>
      deps.db.transaction((tx) => markRepoAccessLost(tx, runId, repo, deps.clock.now()));
    const alertsDuring = async (runId: string, fn: () => Promise<void>) => {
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
    };

    it('a slice sandbox: no alert and no recovery (the slice waits for the repo once its sandbox is gone)', async () => {
      const seeded = await deadlineRun(deps, 'running');
      const [slice] = await deps.db
        .insert(slices)
        .values({ runId: seeded.run.id, seq: 1, title: 'S1', summary: 'slice 1', state: 'running' })
        .returning();
      const { token } = await seedSandbox(deps, seeded.run.id, {
        status: 'running',
        job: 'slice',
        sliceId: slice!.id,
      });
      await lose(seeded.run.id, seeded.runRepo.fullName);
      const alerts = await alertsDuring(seeded.run.id, () =>
        sendError(token, { kind: 'ours', step: 'clone', cause: `Couldn't clone ${seeded.runRepo.fullName}.` }),
      );
      expect(alerts).toEqual([]);
      expect(await runOf(seeded.run.id)).toMatchObject({
        status: 'running',
        recoveryCount: 0,
        githubHoldReason: 'repo_access_lost',
      });
    });

    it('the main sandbox (setting up): ends failed / repo_access_lost, refunded, no error_event alert', async () => {
      const a = await started();
      await lose(a.run.id, a.runRepo.fullName);
      const alerts = await alertsDuring(a.run.id, () =>
        sendError(a.token, { kind: 'ours', step: 'clone', cause: `Couldn't clone ${a.runRepo.fullName}.` }),
      );
      // Only the alert every failed run gets: the clone error isn't reported as ours.
      expect(alerts).toEqual(['run_failed']);
      expect(await runOf(a.run.id)).toMatchObject({
        status: 'failed',
        endReason: 'repo_access_lost',
        recoveryCount: 0,
        endKind: 'user',
        githubBlockedAt: null,
        endDetail: `We lost access to ${a.runRepo.fullName} before the run could start, so nothing was built. You weren't charged.`,
      });
      expect(await refunded(a.run.id)).toBe(true);
    });

    it.each(['disconnected', 'revoked'] as const)(
      'the main sandbox while GitHub is %s: ends failed / github_revoked, refunded, and says to reconnect',
      async (how) => {
        const a = await started();
        const mine = eq(githubConnections.userId, a.user.id);
        if (how === 'disconnected') await deps.db.delete(githubConnections).where(mine);
        else await deps.db.update(githubConnections).set({ status: 'revoked' }).where(mine);
        const alerts = await alertsDuring(a.run.id, () =>
          sendError(a.token, { kind: 'ours', step: 'clone', cause: `Couldn't clone ${a.runRepo.fullName}.` }),
        );
        expect(alerts).toEqual(['run_failed']);
        expect(await runOf(a.run.id)).toMatchObject({
          status: 'failed',
          endReason: 'github_revoked',
          recoveryCount: 0,
          endKind: 'user',
          endDetail: GITHUB_LOST_BEFORE_START,
        });
        expect(await refunded(a.run.id)).toBe(true);
        const notes = await deps.db
          .select()
          .from(notifications)
          .where(eq(notifications.runId, a.run.id));
        expect(notes.map((n) => [n.kind, n.text])).toEqual([
          ['run_failed', expect.stringContaining('because GitHub was disconnected')],
        ]);
      },
    );

    it('a clone error with no lost repo is still ours: recovered', async () => {
      const a = await started();
      await sendError(a.token, { kind: 'ours', step: 'clone', cause: 'network' });
      expect(await runOf(a.run.id)).toMatchObject({ status: 'recovering', recoveryCount: 1 });
    });
  });

  it('work: the run stays active', async () => {
    const a = await started();
    await sendError(a.token, { kind: 'work', step: 'task:t1', cause: 'tests' });
    expect((await runOf(a.run.id)).status).toBe('running');
  });
});
