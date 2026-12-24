import {
  agentCredentials,
  githubConnections,
  notifications,
  questions,
  repos,
  runEvents,
  runnerCommands,
  runRepos,
  runs,
  sandboxes,
  sandboxRequests,
  sliceRepos,
  slices,
  tasks,
} from '@graph-execution-cloud/db';
import { addGrant } from '../usage/balance.js';
import { fromApiId } from '@graph-execution-cloud/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { createSandboxNow, seedRun, seedSandbox, withTx } from '../../../test/runs.js';
import { grantSandboxes } from '../sandboxes/admission.js';
import { isHoursRefunded } from '../../../test/usage.js';
import { recoverRun } from '../sandboxes/recovery.js';
import { buildApp } from '../../app.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toApiId } from '@graph-execution-cloud/shared';
import { runJobsUntilIdle } from '../../../test/helpers.js';
import { seedSlicedRun } from '../../../test/sliced-run.js';
import { publishSliceJob } from '../prs/slice-publish.js';
import { cancelRun, stopRunForAi, stopRunForHours } from './cancel.js';
import { cancelEndReason } from './cancel-reason.js';
import { resumeRun } from './resume.js';
import { endRun, getRunDetail } from './service.js';

let deps: TestDeps;
let app: FastifyInstance;
let n = 16_500;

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

async function setup() {
  const id = ++n;
  const gh = { id, login: `octo-${id}`, token: `gho_cancel_${id}_abcdefghij` };
  deps.fakes.github.addUser(gh);
  const api = await deps.fakes.github.addRepo({
    owner: `acme-${id}`,
    name: 'api',
    access: { [gh.login]: 'push' },
  });
  const { cookie, userId } = await signUpAndLogIn(app, deps);
  const { key } = await createApiKey(app, cookie);
  const { ciphertext, keyVersion } = deps.crypto.encrypt(gh.token);
  await deps.db.insert(githubConnections).values({
    userId,
    githubUserId: gh.id,
    githubLogin: gh.login,
    ciphertext,
    encryptionKeyVersion: keyVersion,
    scopes: ['repo', 'read:org'],
  });
  await deps.db.insert(repos).values({
    userId,
    githubRepoId: api.id,
    fullName: api.fullName,
    isPrivate: true,
  });
  return { cookie, userId, key, repo: api.fullName };
}

type U = Awaited<ReturnType<typeof setup>>;

async function startRun(u: U) {
  const res = await mcpCall(app, u.key, 'start_run', {
    prd: '# Cancel me\n',
    repos: [{ fullName: u.repo }],
    accessMode: 'subscription',
  });
  expect(res.error).toBeUndefined();
  const apiId = res.result.structuredContent.run.id as string;
  return { apiId, runId: fromApiId('run', apiId) };
}

/** A running run with a sandbox and tasks in the given states (task 1 first). */
async function runningRun(
  u: U,
  states: (typeof tasks.$inferInsert)['state'][],
  sandboxStatus: 'running' | 'paused' = 'running',
) {
  const r = await startRun(u);
  await deps.db
    .update(runs)
    .set({ status: 'running', computeCountingSince: deps.clock.now() })
    .where(eq(runs.id, r.runId));
  await seedSandbox(deps, r.runId, { status: sandboxStatus });
  const [rr] = await deps.db
    .select()
    .from(runRepos)
    .where(eq(runRepos.runId, r.runId));
  await deps.db.insert(tasks).values(
    states.map((state, i) => ({
      runId: r.runId,
      runRepoId: rr!.id,
      seq: i + 1,
      engineTaskId: `t${i + 1}`,
      title: `Task ${i + 1}`,
      spec: 's',
      provider: 'claude',
      state,
      startedAt: state === 'not_started' ? null : deps.clock.now(),
    })),
  );
  return r;
}

const cancel = (u: U, apiId: string) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/runs/${apiId}/cancel`,
    headers: { cookie: u.cookie },
  });

const commandsOf = (runId: string) =>
  deps.db.select().from(runnerCommands).where(eq(runnerCommands.runId, runId));

async function jobsFor(runId: string, name: string) {
  const { rows } = await deps.pool.query(
    `select j.key from graphile_worker._private_jobs j
     join graphile_worker._private_tasks t on t.id = j.task_id
     where t.identifier = $1 and j.payload->>'runId' = $2`,
    [name, runId],
  );
  return rows;
}

describe('cancelRun', () => {
  it('in queued: cancelled at once, refunded, its requests cancelled, and a later grant creates nothing', async () => {
    // The cap is full: another user's run holds the only free slot (a paused sandbox).
    const other = await seedRun(deps, { status: 'waiting_for_github' });
    const { sandbox: filler } = await seedSandbox(deps, other.run.id, { status: 'paused' });
    const [{ live }] = (
      await deps.pool.query<{ live: number }>(
        `select count(*)::int as live from sandboxes where status in ('creating','running','paused')`,
      )
    ).rows as [{ live: number }];
    const headroom = deps.config.SANDBOX_NEW_RUN_HEADROOM;
    deps.config.MAX_SANDBOXES = live;
    deps.config.SANDBOX_NEW_RUN_HEADROOM = 0;
    try {
      const u = await setup();
      const r = await startRun(u);
      expect((await deps.db.select().from(runs).where(eq(runs.id, r.runId)))[0]!.status).toBe(
        'queued',
      );

      const res = await cancel(u, r.apiId);
      expect(res.statusCode).toBe(200);
      expect(res.json().run).toMatchObject({
        status: 'cancelled',
        endReason: 'user_cancelled',
        refunded: true,
        queuePosition: null,
        end: { status: 'cancelled', reason: 'user_cancelled', refunded: true },
        prs: [{ state: 'pending' }],
      });
      expect(await isHoursRefunded(deps, r.runId)).toBe(true);
      const requests = await deps.db
        .select()
        .from(sandboxRequests)
        .where(eq(sandboxRequests.runId, r.runId));
      expect(requests).toHaveLength(1);
      expect(requests[0]!.cancelledAt).toEqual(deps.clock.now());
      expect(requests[0]!.grantedAt).toBeNull();

      // A slot comes free: the grant creates nothing for the cancelled run.
      await deps.db
        .update(sandboxes)
        .set({ status: 'destroyed', destroyedAt: deps.clock.now() })
        .where(eq(sandboxes.id, filler.id));
      await grantSandboxes(deps);
      expect(
        await deps.db.select().from(sandboxes).where(eq(sandboxes.runId, r.runId)),
      ).toEqual([]);
      expect(await jobsFor(r.runId, 'create_sandbox')).toEqual([]);
      expect((await commandsOf(r.runId)).map((c) => c.type)).toEqual([]);
    } finally {
      deps.config.MAX_SANDBOXES = 0;
      deps.config.SANDBOX_NEW_RUN_HEADROOM = headroom;
    }
  });

  it('in starting: cancelled, refunded, and no sandbox is created afterwards', async () => {
    const u = await setup();
    const r = await startRun(u);
    const res = await cancel(u, r.apiId);
    expect(res.statusCode).toBe(200);
    expect(res.json().run).toMatchObject({
      status: 'cancelled',
      endReason: 'user_cancelled',
      refunded: true,
      end: {
        status: 'cancelled',
        reason: 'user_cancelled',
        refunded: true,
        detail:
          'You cancelled this run.',
        notDone: [],
        dropped: [],
      },
      prs: [{ state: 'pending' }],
    });
    expect(await isHoursRefunded(deps, r.runId)).toBe(true);

    // The first sandbox's row was inserted when its request was granted (`start_run`); the create
    // job finds the run ended, creates nothing and gives the row's slot back.
    const create = vi.spyOn(deps.sandboxes, 'create');
    expect(await createSandboxNow(deps, r.runId)).toMatchObject({
      status: 'destroyed',
      providerSandboxId: null,
    });
    expect(create).not.toHaveBeenCalled();
    create.mockRestore();
  });

  it('while a task runs and none merged: cancelled, refunded, and the runner shuts down', async () => {
    const u = await setup();
    const r = await runningRun(u, ['running', 'not_started']);
    const res = await cancel(u, r.apiId);
    expect(res.statusCode).toBe(200);
    expect(res.json().run).toMatchObject({
      status: 'cancelled',
      refunded: true,
      end: {
        detail: 'You cancelled this run.',
        refunded: true,
      },
    });
    expect((await commandsOf(r.runId)).map((c) => c.type)).toEqual([
      'shutdown',
    ]);
    expect(await jobsFor(r.runId, 'destroy_sandbox')).toHaveLength(1);
  });

  it('after a merged task: opening_prs, a cancel command, and the open questions withdrawn', async () => {
    const u = await setup();
    const r = await runningRun(u, ['merged', 'running', 'not_started']);
    const [q] = await deps.db
      .insert(questions)
      .values({
        runId: r.runId,
        kind: 'clarify',
        prompt: 'Which?',
        reason: 'r',
        recommendationReason: 'r',
        options: [{ id: 'a' }, { id: 'b' }],
        expiresAt: new Date(TEST_START_TIME.getTime() + 3_600_000),
      })
      .returning();

    const res = await cancel(u, r.apiId);
    expect(res.statusCode).toBe(200);
    expect(res.json().run).toMatchObject({ status: 'opening_prs', end: null });
    expect((await commandsOf(r.runId)).map((c) => c.type)).toEqual(['cancel']);
    const [qRow] = await deps.db
      .select()
      .from(questions)
      .where(eq(questions.id, q!.id));
    expect(qRow!.status).toBe('withdrawn');
    const events = await deps.db
      .select()
      .from(runEvents)
      .where(
        and(eq(runEvents.runId, r.runId), eq(runEvents.type, 'run.status')),
      );
    expect(events.at(-1)!.data).toMatchObject({
      from: 'running',
      to: 'opening_prs',
      cancelRequested: true,
    });
    expect(await jobsFor(r.runId, 'resume_sandbox')).toHaveLength(0);
    expect(await isHoursRefunded(deps, r.runId)).toBe(false);
  });

  it('after a merged task with the sandbox paused: queues resume_sandbox', async () => {
    const u = await setup();
    const r = await runningRun(u, ['merged', 'escalated'], 'paused');
    expect((await cancel(u, r.apiId)).statusCode).toBe(200);
    expect(await jobsFor(r.runId, 'resume_sandbox')).toHaveLength(1);
    expect((await commandsOf(r.runId)).map((c) => c.type)).toEqual(['cancel']);
  });

  it('after a merged task while recovering: the next sandbox publishes the drafts, without a sign-in (F1)', async () => {
    const u = await setup();
    const r = await runningRun(u, ['merged', 'running', 'not_started']);
    await deps.db
      .update(runs)
      .set({ checkpointRef: `checkpoints/${r.runId}/1.tar.gz` })
      .where(eq(runs.id, r.runId));
    // The sandbox died: generation 1 is `lost`, and generation 2 is still queued.
    await withTx(deps.db, (tx) =>
      recoverRun(tx, deps, r.runId, 'sandbox_lost'),
    );
    const [before] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, r.runId));
    expect(before!.status).toBe('recovering');

    const res = await cancel(u, r.apiId);
    expect(res.statusCode).toBe(200);
    expect(res.json().run).toMatchObject({ status: 'opening_prs', end: null });
    expect((await commandsOf(r.runId)).map((c) => c.type)).toEqual(['cancel']);
    expect(await isHoursRefunded(deps, r.runId)).toBe(false);

    // Generation 2 comes up: no sign-in (a subscription run), the config says the run was cancelled.
    const { token } = await seedSandbox(deps, r.runId, { generation: 2 });
    const hello = await app.inject({
      method: 'POST',
      url: '/runner/v1/hello',
      headers: { authorization: `Bearer ${token}` },
      payload: { generation: 2 },
    });
    expect(hello.statusCode).toBe(200);
    expect(hello.json()).toMatchObject({
      cancelRequested: true,
      restore: { mergedEngineTaskIds: ['t1'] },
    });
    const [after] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, r.runId));
    expect(after!.status).toBe('opening_prs');
  });

  it('cancelled with finished work, then the sandbox died: the next sandbox goes straight to opening_prs', async () => {
    const u = await setup();
    const r = await runningRun(u, ['merged', 'running']);
    await deps.db
      .update(runs)
      .set({ checkpointRef: `checkpoints/${r.runId}/1.tar.gz` })
      .where(eq(runs.id, r.runId));
    expect((await cancel(u, r.apiId)).statusCode).toBe(200);
    await withTx(deps.db, (tx) =>
      recoverRun(tx, deps, r.runId, 'sandbox_lost'),
    );
    const [mid] = await deps.db.select().from(runs).where(eq(runs.id, r.runId));
    // `opening_prs` has no move to `recovering`: the replacement sandbox publishes.
    expect(mid!.status).toBe('opening_prs');

    const { token } = await seedSandbox(deps, r.runId, { generation: 2 });
    const hello = await app.inject({
      method: 'POST',
      url: '/runner/v1/hello',
      headers: { authorization: `Bearer ${token}` },
      payload: { generation: 2 },
    });
    expect(hello.statusCode).toBe(200);
    expect(hello.json().cancelRequested).toBe(true);
    const [after] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, r.runId));
    expect(after!.status).toBe('opening_prs');
  });

  it('twice: run_already_ended the second time', async () => {
    const u = await setup();
    const r = await startRun(u);
    expect((await cancel(u, r.apiId)).statusCode).toBe(200);
    const again = await cancel(u, r.apiId);
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toMatchObject({
      code: 'run_already_ended',
      message: 'This run already ended.',
    });
  });

  it('another user’s run: run_not_found', async () => {
    const a = await setup();
    const b = await setup();
    const r = await startRun(a);
    const res = await cancel(b, r.apiId);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('run_not_found');
    expect((await cancel(b, 'run_nope')).statusCode).toBe(404);
    const [row] = await deps.db.select().from(runs).where(eq(runs.id, r.runId));
    expect(row!.status).toBe('starting');
  });

  it('MCP cancel_run behaves the same', async () => {
    const u = await setup();
    const r = await startRun(u);
    const res = await mcpCall(app, u.key, 'cancel_run', { runId: r.apiId });
    expect(res.error).toBeUndefined();
    expect(res.result.structuredContent).toMatchObject({
      status: 'cancelled',
      endDetail: 'You cancelled this run.',
      prs: [{ state: 'pending' }],
    });
    const again = await mcpCall(app, u.key, 'cancel_run', { runId: r.apiId });
    expect(JSON.stringify(again)).toContain('run_already_ended');

    const status = await mcpCall(app, u.key, 'get_run_status', {
      runId: r.apiId,
    });
    expect(status.result.structuredContent.run.end).toMatchObject({
      reason: 'user_cancelled',
      refunded: true,
    });
  });
});

describe('cancel semantics (R9)', () => {
  const notificationsOf = (runId: string) =>
    deps.db.select().from(notifications).where(eq(notifications.runId, runId));
  const runRow = async (runId: string) =>
    (await deps.db.select().from(runs).where(eq(runs.id, runId)))[0]!;

  it('no merged work: cancelled and refunded at once, with no notification', async () => {
    const u = await setup();
    const r = await runningRun(u, ['running']);
    const res = await cancel(u, r.apiId);
    expect(res.json().run).toMatchObject({ status: 'cancelled', refunded: true });
    expect((await runRow(r.runId)).cancelRequestedAt).not.toBeNull();
    expect(await isHoursRefunded(deps, r.runId)).toBe(true);
    expect(await notificationsOf(r.runId)).toEqual([]);
  });

  it('merged work in slices: opening_prs with cancel_requested_at, every slice sandbox stopped; then cancelled, charged, no notification', async () => {
    const u = await setup();
    const r = await startRun(u);
    await deps.db
      .update(runs)
      .set({ status: 'running', computeCountingSince: deps.clock.now() })
      .where(eq(runs.id, r.runId));
    const [rr] = await deps.db.select().from(runRepos).where(eq(runRepos.runId, r.runId));
    const [s1] = await deps.db
      .insert(slices)
      .values({ runId: r.runId, seq: 1, title: 'S1', summary: 's1', state: 'running' })
      .returning();
    const [s2] = await deps.db
      .insert(slices)
      .values({ runId: r.runId, seq: 2, title: 'S2', summary: 's2', parentSliceId: s1!.id })
      .returning();
    for (const s of [s1!, s2!])
      await deps.db.insert(sliceRepos).values({
        sliceId: s.id,
        runRepoId: rr!.id,
        headBranch: `gx/r-s${s.seq}`,
        baseRef: 'main',
      });
    await deps.db.insert(tasks).values([
      { runId: r.runId, runRepoId: rr!.id, sliceId: s1!.id, seq: 1, engineTaskId: 't1', title: 'T1', spec: 's', provider: 'claude', state: 'merged' },
      { runId: r.runId, runRepoId: rr!.id, sliceId: s1!.id, seq: 2, engineTaskId: 't2', title: 'T2', spec: 's', provider: 'claude', state: 'running' },
      { runId: r.runId, runRepoId: rr!.id, sliceId: s2!.id, seq: 3, engineTaskId: 't3', title: 'T3', spec: 's', provider: 'claude' },
    ]);
    // The main sandbox is the login relay; slice 1 builds in its own sandbox.
    const main = await seedSandbox(deps, r.runId, { status: 'running' });
    const slice = await seedSandbox(deps, r.runId, { job: 'slice', sliceId: s1!.id, status: 'running' });

    const res = await cancel(u, r.apiId);
    expect(res.statusCode).toBe(200);
    expect(res.json().run).toMatchObject({ status: 'opening_prs', end: null });
    expect((await runRow(r.runId)).cancelRequestedAt).not.toBeNull();
    const cmds = await commandsOf(r.runId);
    expect(cmds.map((c) => [c.type, c.sandboxId]).sort()).toEqual(
      [
        ['cancel', main.sandbox.id],
        ['cancel', slice.sandbox.id],
      ].sort(),
    );
    // Slice 2 never started: skipped, so nothing waits for it.
    const [s2Row] = await deps.db.select().from(slices).where(eq(slices.id, s2!.id));
    expect(s2Row).toMatchObject({
      state: 'skipped',
      failureReason: 'The run was cancelled before the slice started.',
    });

    // Slice 1 wraps up and reports; it had nothing to bundle in this repo.
    const events = await app.inject({
      method: 'POST',
      url: '/runner/v1/events',
      headers: { authorization: `Bearer ${slice.token}` },
      payload: {
        seq: 1,
        events: [
          {
            type: 'slice_finished',
            sliceSeq: 1,
            state: 'failed',
            reason: 'The run stopped before the slice finished.',
            repos: [
              { sliceSeq: 1, runRepoId: rr!.id, bundleKey: null, setupFileAdded: false },
            ],
          },
        ],
      },
    });
    expect(events.statusCode, events.body).toBe(200);
    expect(await runRow(r.runId)).toMatchObject({
      status: 'cancelled',
      endReason: 'user_cancelled',
    });
    expect(await isHoursRefunded(deps, r.runId)).toBe(false);
    expect(await notificationsOf(r.runId)).toEqual([]);
  });

  it.each(['starting', 'setting_up', 'planning'] as const)(
    'a resumed run with merged work, cancelled again in %s with no slice sandbox yet: cancelled, charged, and it can be resumed',
    async (status) => {
      const u = await setup();
      const r = await startRun(u);
      const now = deps.clock.now();
      await deps.db
        .update(runs)
        .set({
          status: 'cancelled',
          endReason: 'user_cancelled',
          endedAt: now,
          cancelRequestedAt: now,
          checkpointRef: `runs/${r.runId}/checkpoint.tar.gz`,
          checkpointPhase: 'running',
        })
        .where(eq(runs.id, r.runId));
      const [rr] = await deps.db.select().from(runRepos).where(eq(runRepos.runId, r.runId));
      const [slice] = await deps.db
        .insert(slices)
        .values({ runId: r.runId, seq: 1, title: 'S1', summary: 's1', state: 'pending' })
        .returning();
      await deps.db.insert(sliceRepos).values({
        sliceId: slice!.id,
        runRepoId: rr!.id,
        headBranch: 'gx/r-s1',
        baseRef: 'main',
      });
      await deps.db.insert(tasks).values([
        { runId: r.runId, runRepoId: rr!.id, sliceId: slice!.id, seq: 1, engineTaskId: 't1', title: 'T1', spec: 's', provider: 'claude', state: 'merged' },
        { runId: r.runId, runRepoId: rr!.id, sliceId: slice!.id, seq: 2, engineTaskId: 't2', title: 'T2', spec: 's', provider: 'claude' },
      ]);
      await seedSandbox(deps, r.runId, { status: 'destroyed' });
      // The new main sandbox waits for a free slot: it doesn't exist yet.
      await resumeRun(deps, u.userId, r.apiId);
      if (status !== 'starting')
        await deps.db.update(runs).set({ status }).where(eq(runs.id, r.runId));

      const res = await cancel(u, r.apiId);
      expect(res.statusCode, res.body).toBe(200);
      expect(await runRow(r.runId)).toMatchObject({
        status: 'cancelled',
        endReason: 'user_cancelled',
      });
      expect(await isHoursRefunded(deps, r.runId)).toBe(false);
      expect(await notificationsOf(r.runId)).toEqual([]);
      const waiting = await deps.db
        .select()
        .from(sandboxRequests)
        .where(
          and(
            eq(sandboxRequests.runId, r.runId),
            isNull(sandboxRequests.grantedAt),
            isNull(sandboxRequests.cancelledAt),
          ),
        );
      expect(waiting).toEqual([]);

      // The slice it stopped is open again after the next resume.
      await resumeRun(deps, u.userId, r.apiId);
      const [again] = await deps.db.select().from(slices).where(eq(slices.id, slice!.id));
      expect(again!.state).toBe('pending');
    },
  );

  it('waiting_for_github: cancelled and refunded, nothing published', async () => {
    const u = await setup();
    const r = await runningRun(u, ['merged']);
    await deps.db
      .update(runs)
      .set({ status: 'waiting_for_github', computeCountingSince: null })
      .where(eq(runs.id, r.runId));
    const res = await cancel(u, r.apiId);
    expect(res.json().run).toMatchObject({
      status: 'cancelled',
      endReason: 'user_cancelled',
      refunded: true,
    });
    expect(await isHoursRefunded(deps, r.runId)).toBe(true);
    expect(await jobsFor(r.runId, 'publish_slice')).toHaveLength(0);
    expect(await notificationsOf(r.runId)).toEqual([]);
  });

  it('during opening_prs: not ignored, the run ends cancelled once the publishes finish', async () => {
    const u = await setup();
    const r = await runningRun(u, ['merged']);
    await deps.db
      .update(runs)
      .set({ status: 'opening_prs', computeCountingSince: null })
      .where(eq(runs.id, r.runId));
    const res = await cancel(u, r.apiId);
    expect(res.statusCode).toBe(200);
    // The run has no slice left and nothing to publish: it ends at once, cancelled and charged.
    expect(await runRow(r.runId)).toMatchObject({
      status: 'cancelled',
      endReason: 'user_cancelled',
    });
    expect((await runRow(r.runId)).cancelRequestedAt).not.toBeNull();
    expect(await isHoursRefunded(deps, r.runId)).toBe(false);
    expect(await notificationsOf(r.runId)).toEqual([]);
  });
});

describe('ai_unavailable: the run stops through the cancel path (R4.4)', () => {
  let tmp: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'gx-ai-unavailable-'));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  let seq = 0;
  async function send(token: string, events: unknown[]) {
    const res = await app.inject({
      method: 'POST',
      url: '/runner/v1/events',
      headers: { authorization: `Bearer ${token}` },
      payload: { seq: ++seq, events },
    });
    expect(res.statusCode, res.body).toBe(200);
  }
  const runRow = async (runId: string) =>
    (await deps.db.select().from(runs).where(eq(runs.id, runId)))[0]!;

  /** A running two-slice run: slice 1 builds (one task merged) in its sandbox, slice 2 waits on it. */
  async function building() {
    const s = await seedSlicedRun(deps, tmp, {
      status: 'running',
      slices: [
        {
          seq: 1,
          title: 'Cart',
          state: 'running',
          parent: null,
          tasks: [
            { title: 'Add the cart', state: 'merged' },
            { title: 'Add the cart total', state: 'running' },
          ],
          files: { 'src/cart.ts': 'export const cart = 1;\n' },
        },
        {
          seq: 2,
          title: 'Coupons',
          state: 'pending',
          parent: 1,
          tasks: [{ title: 'Add coupons', state: 'not_started' }],
        },
      ],
    });
    const checkpoint = `runs/${s.run.id}/slices/1/checkpoint.tar.gz`;
    await deps.store.put(checkpoint, Buffer.from('tar'));
    await deps.db
      .update(slices)
      .set({ checkpointRef: checkpoint })
      .where(eq(slices.id, s.ids.get(1)!));
    await deps.db
      .update(runs)
      .set({ computeCountingSince: deps.clock.now() })
      .where(eq(runs.id, s.run.id));
    const box = await seedSandbox(deps, s.run.id, {
      job: 'slice',
      sliceId: s.ids.get(1)!,
      status: 'running',
    });
    return { ...s, box, checkpoint, apiId: toApiId('run', s.run.id) };
  }

  it('ends cancelled / ai_unavailable after publishing a draft for the unfinished slice; checkpoints kept, resumable, and the resume reopens the stopped slices', async () => {
    const s = await building();
    await send(s.box.token, [{ type: 'ai_waiting', status: 429 }]);
    await send(s.box.token, [{ type: 'ai_unavailable', waitedMs: 3_600_000 }]);

    const stopping = await runRow(s.run.id);
    expect(stopping.status).toBe('opening_prs');
    expect(stopping.cancelRequestedAt).not.toBeNull();
    const [moved] = (
      await deps.db
        .select()
        .from(runEvents)
        .where(and(eq(runEvents.runId, s.run.id), eq(runEvents.type, 'run.status')))
    ).filter((e) => (e.data as { to?: string }).to === 'opening_prs');
    expect(moved!.data).toMatchObject({
      cancelRequested: true,
      endReason: 'ai_unavailable',
      openSlices: [1, 2],
    });
    // Every live sandbox stops: the slice sandbox and the main one.
    const cmds = await commandsOf(s.run.id);
    expect(cmds.map((c) => c.type)).toEqual(['cancel', 'cancel']);
    expect(cmds.map((c) => c.sandboxId)).toContain(s.box.sandbox.id);
    const [slice2] = await deps.db.select().from(slices).where(eq(slices.id, s.ids.get(2)!));
    expect(slice2!.state).toBe('skipped');

    // Another one (the same or another sandbox) changes nothing.
    await send(s.box.token, [{ type: 'ai_unavailable' }]);
    expect(await commandsOf(s.run.id)).toHaveLength(2);

    // The slice sandbox wraps up: its merged work is bundled and published as a draft.
    await s.sliceBundle(1);
    await deps.db
      .update(slices)
      .set({ state: 'failed', failureReason: 'The run stopped before the slice finished.' })
      .where(eq(slices.id, s.ids.get(1)!));
    await deps.db
      .update(sandboxes)
      .set({ status: 'destroyed', destroyedAt: deps.clock.now() })
      .where(eq(sandboxes.runId, s.run.id));
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    await runJobsUntilIdle(deps, { only: ['publish_slice', 'delete_checkpoint'] });

    const prs = deps.fakes.github.pullRequests(s.api);
    expect(prs.map((p) => [p.head, p.draft])).toEqual([[s.branch(1), true]]);
    // The draft says the AI provider stopped the run, not the user.
    expect(prs[0]!.body).toContain('the AI provider was unavailable');
    expect(prs[0]!.body).not.toContain('the run was cancelled');
    const ended = await runRow(s.run.id);
    expect(ended).toMatchObject({
      status: 'cancelled',
      endReason: 'ai_unavailable',
      endKind: 'none',
      endDetail:
        "The AI provider couldn't be reached for an hour, so the run stopped. Finished work is in the pull requests. You can resume the run within 7 days.",
    });
    // Charged like a cancel with merged work.
    expect(await isHoursRefunded(deps, s.run.id)).toBe(false);
    // The checkpoints stay for the resume.
    const [slice1] = await deps.db.select().from(slices).where(eq(slices.id, s.ids.get(1)!));
    expect(slice1!.checkpointRef).toBe(s.checkpoint);
    expect(await deps.store.get(s.checkpoint)).not.toBeNull();
    const view = await getRunDetail(deps, s.user.id, s.apiId);
    expect(view.resumableUntil).not.toBeNull();

    // On an ended run it's a no-op too.
    expect(await withTx(deps.db, (tx) => stopRunForAi(tx, deps, s.run.id))).toBe(false);

    await withTx(deps.db, (tx) =>
      addGrant(tx, s.user.id, { kind: 'admin', ms: 100 * 3_600_000 }, deps.clock.now()),
    );
    // The run uses the user's API key, so the resume needs one.
    const { ciphertext, keyVersion } = deps.crypto.encrypt('sk-ant-test');
    await deps.db.insert(agentCredentials).values({
      userId: s.user.id,
      provider: 'anthropic',
      ciphertext,
      encryptionKeyVersion: keyVersion,
      hint: 'test',
      status: 'valid',
    });
    await resumeRun(deps, s.user.id, s.apiId);
    const after = await deps.db.select().from(slices).where(eq(slices.runId, s.run.id));
    expect(after.map((x) => [x.seq, x.state]).sort()).toEqual([
      [1, 'pending'],
      [2, 'pending'],
    ]);
  });

  it('with the reset time known, the end says when it resets', async () => {
    const s = await building();
    await deps.db
      .update(runs)
      .set({ aiResetsAt: new Date(deps.clock.now().getTime() + 3 * 3600_000) })
      .where(eq(runs.id, s.run.id));
    // Nothing merged yet in this one: it ends at once, refunded.
    await deps.db
      .update(tasks)
      .set({ state: 'running' })
      .where(eq(tasks.runId, s.run.id));
    await send(s.box.token, [{ type: 'ai_unavailable' }]);
    const ended = await runRow(s.run.id);
    expect(ended).toMatchObject({ status: 'cancelled', endReason: 'ai_unavailable', endKind: 'none' });
    expect(ended.endDetail).toMatch(
      /^The AI provider's usage limit was reached, and it resets at \d\d:\d\d( on .+)?\. Finished work is in the pull requests\. Resume the run after that, within 7 days\.$/,
    );
    expect(await isHoursRefunded(deps, s.run.id)).toBe(true);
  });

  it('a reset time that passed already is unknown: the end says the provider couldn’t be reached', async () => {
    const s = await building();
    // An earlier, short 429 (retry-after: 30) hours ago.
    await deps.db
      .update(runs)
      .set({ aiResetsAt: new Date(deps.clock.now().getTime() - 4 * 3600_000) })
      .where(eq(runs.id, s.run.id));
    expect((await getRunDetail(deps, s.user.id, s.apiId)).aiResetsAt).toBeNull();
    await deps.db
      .update(tasks)
      .set({ state: 'running' })
      .where(eq(tasks.runId, s.run.id));
    await send(s.box.token, [{ type: 'ai_unavailable' }]);
    expect((await runRow(s.run.id)).endDetail).toBe(
      "The AI provider couldn't be reached for an hour, so the run stopped. Finished work is in the pull requests. You can resume the run within 7 days.",
    );
  });

  it('a user cancel still ends user_cancelled', async () => {
    const s = await building();
    await cancelRun(deps, s.user.id, s.apiId);
    await s.sliceBundle(1);
    await deps.db
      .update(slices)
      .set({ state: 'failed' })
      .where(eq(slices.id, s.ids.get(1)!));
    await deps.db
      .update(sandboxes)
      .set({ status: 'destroyed', destroyedAt: deps.clock.now() })
      .where(eq(sandboxes.runId, s.run.id));
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    await runJobsUntilIdle(deps, { only: ['publish_slice'] });
    expect(await runRow(s.run.id)).toMatchObject({
      status: 'cancelled',
      endReason: 'user_cancelled',
    });
  });
});

describe('stopRunForHours: the run ran out of hours', () => {
  const lockedRun = (runId: string) =>
    withTx(deps.db, async (tx) => {
      const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update');
      return stopRunForHours(tx, deps, run!);
    });
  const runRow = async (runId: string) =>
    (await deps.db.select().from(runs).where(eq(runs.id, runId)))[0]!;

  it('with a merged task: moves to opening_prs with out_of_hours, stops counting, cancels the sandboxes, ends charged', async () => {
    const u = await setup();
    const r = await runningRun(u, ['merged', 'running']);
    deps.clock.advance(10 * 60_000);
    expect(await lockedRun(r.runId)).toBe(true);
    const row = await runRow(r.runId);
    expect(row.status).toBe('opening_prs');
    expect(row.cancelRequestedAt).not.toBeNull();
    expect(row.computeCountingSince).toBeNull();
    expect(row.computeUsedMs).toBe(10 * 60_000);
    const [moved] = (
      await deps.db
        .select()
        .from(runEvents)
        .where(and(eq(runEvents.runId, r.runId), eq(runEvents.type, 'run.status')))
    ).filter((e) => (e.data as { to?: string }).to === 'opening_prs');
    expect(moved!.data).toMatchObject({ cancelRequested: true, endReason: 'out_of_hours' });
    expect((await commandsOf(r.runId)).map((c) => c.type)).toEqual(['cancel']);
    // A second stop changes nothing.
    expect(await lockedRun(r.runId)).toBe(false);

    // Once published, the run ends with the reason it was stopped with, and is not refunded.
    await deps.db.transaction(async (tx) => {
      await endRun(tx, deps, r.runId, {
        status: 'cancelled',
        endReason: await cancelEndReason(tx, r.runId),
      });
    });
    expect(await runRow(r.runId)).toMatchObject({
      status: 'cancelled',
      endReason: 'out_of_hours',
    });
    expect(await isHoursRefunded(deps, r.runId)).toBe(false);
  });

  it('with no merged task: ends at once, not refunded', async () => {
    const u = await setup();
    const r = await runningRun(u, ['running']);
    deps.clock.advance(10 * 60_000);
    expect(await lockedRun(r.runId)).toBe(true);
    expect(await runRow(r.runId)).toMatchObject({
      status: 'cancelled',
      endReason: 'out_of_hours',
      computeCountingSince: null,
    });
    expect(await isHoursRefunded(deps, r.runId)).toBe(false);
  });

  it('does nothing on a run already cancelled or ended', async () => {
    const u = await setup();
    const r = await runningRun(u, ['running']);
    await cancel(u, r.apiId);
    expect(await lockedRun(r.runId)).toBe(false);
  });
});
