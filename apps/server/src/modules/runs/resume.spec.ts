import {
  agentCredentials,
  githubConnections,
  hourGrants,
  notifications,
  repos,
  runRepos,
  runs,
  sandboxes,
  sliceRepos,
  slices,
  runnerCommands,
  tasks,
  usageDays,
  usageLedger,
  users,
  withTx,
} from '@graph-execution-cloud/db';
import { CONTACT_EMAIL, fromApiId } from '@graph-execution-cloud/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedSandbox } from '../../../test/runs.js';
import { isHoursRefunded, seedGrant, seedHours } from '../../../test/usage.js';
import { buildApp } from '../../app.js';
import { RESUME_WINDOW_MS, resumeRefusal } from './resumable.js';
import { createSandbox, type SandboxJobPayload } from '../sandboxes/jobs.js';
import { checkDeadlines } from '../deadlines/service.js';
import { RESUME_SIGN_IN_TIMEOUT_DETAIL } from '../deadlines/sign-in.js';
import { moveRun } from './state.js';
import { startCounting, stopCounting } from './compute.js';
import { endRun } from './service.js';
import { addGrant } from '../usage/balance.js';
import { balanceOf } from '../usage/balance.js';

let deps: TestDeps;
let app: FastifyInstance;
let n = 17_500;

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

const MIN = 60_000;

async function setup(opts: { grantHours?: number } = {}) {
  const id = ++n;
  const gh = { id, login: `octo-${id}`, token: `gho_resume_${id}_abcdefghij` };
  deps.fakes.github.addUser(gh);
  const api = await deps.fakes.github.addRepo({
    owner: `acme-${id}`,
    name: 'api',
    access: { [gh.login]: 'push' },
  });
  const { cookie, userId } = await signUpAndLogIn(app, deps, {
    grantHours: opts.grantHours,
  });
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
  return { cookie, userId, key, repo: api.fullName, token: gh.token };
}

type U = Awaited<ReturnType<typeof setup>>;

async function startRun(u: U) {
  const res = await mcpCall(app, u.key, 'start_run', {
    prd: '# Resume me\n',
    repos: [{ fullName: u.repo }],
    accessMode: 'subscription',
  });
  expect(res.error).toBeUndefined();
  const apiId = res.result.structuredContent.run.id as string;
  return { apiId, runId: fromApiId('run', apiId) };
}

/** A run the user cancelled now, after a task merged; with a run checkpoint unless `checkpoint: false`. */
async function cancelledRun(u: U, opts: { checkpoint?: boolean } = {}) {
  const r = await startRun(u);
  await deps.db
    .update(runs)
    .set({
      status: 'cancelled',
      endReason: 'user_cancelled',
      endedAt: deps.clock.now(),
      cancelRequestedAt: deps.clock.now(),
      checkpointRef:
        opts.checkpoint === false ? null : `runs/${r.runId}/checkpoint.tar.gz`,
    })
    .where(eq(runs.id, r.runId));
  return r;
}

const resumeRest = (
  u: U,
  apiId: string,
  body?: { acceptLowHours?: boolean },
) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/runs/${apiId}/resume`,
    headers: { cookie: u.cookie },
    ...(body ? { payload: body } : {}),
  });
const resumeMcp = (
  u: U,
  apiId: string,
  extra: { acceptLowHours?: boolean } = {},
) => mcpCall(app, u.key, 'resume_run', { runId: apiId, ...extra });
const runRow = async (runId: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, runId)))[0]!;
const detail = async (u: U, apiId: string) =>
  (
    await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${apiId}`,
      headers: { cookie: u.cookie },
    })
  ).json().run;

describe('resume_run', () => {
  it('resumes the same run: 200, cancelled → starting, cancel and end cleared, a new main sandbox queued', async () => {
    const u = await setup();
    const r = await cancelledRun(u);
    await seedSandbox(deps, r.runId, { generation: 1, status: 'destroyed' });
    const res = await resumeRest(u, r.apiId);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().run).toMatchObject({ id: r.apiId, status: 'starting' });
    expect(await runRow(r.runId)).toMatchObject({
      status: 'starting',
      cancelRequestedAt: null,
      endedAt: null,
      endReason: null,
      endDetail: null,
    });
    const { rows } = await deps.pool.query(
      `select j.key from graphile_worker._private_jobs j
       join graphile_worker._private_tasks t on t.id = j.task_id
       where t.identifier = 'create_sandbox' and j.payload->>'runId' = $1`,
      [r.runId],
    );
    expect(rows.map((x) => x.key)).toContain(`create_sandbox:${r.runId}:2`);
  });

  it('the new main sandbox gets none of the commands meant for the old one', async () => {
    const u = await setup();
    const r = await startRun(u);
    await deps.db
      .update(runs)
      .set({
        status: 'planning',
        checkpointRef: `runs/${r.runId}/checkpoint.tar.gz`,
        checkpointPhase: 'planning',
      })
      .where(eq(runs.id, r.runId));
    const old = await seedSandbox(deps, r.runId, { status: 'running' });
    // Never acked, for whichever sandbox polls; and a `shutdown` from before they were addressed.
    await deps.db.insert(runnerCommands).values([
      { runId: r.runId, type: 'cancel' },
      { runId: r.runId, type: 'shutdown' },
    ]);
    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${r.apiId}/cancel`,
      headers: { cookie: u.cookie },
    });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    await deps.db
      .update(sandboxes)
      .set({ status: 'destroyed', destroyedAt: deps.clock.now() })
      .where(eq(sandboxes.id, old.sandbox.id));

    expect((await resumeRest(u, r.apiId)).statusCode).toBe(200);
    const next = await seedSandbox(deps, r.runId, { generation: 2, status: 'running' });
    const polled = await app.inject({
      method: 'GET',
      url: '/runner/v1/commands?wait=0',
      headers: { authorization: `Bearer ${next.token}` },
    });
    expect(polled.statusCode, polled.body).toBe(200);
    expect(polled.json().commands).toEqual([]);
  });

  it('keeps the slicePrs and prSize the run started with, whatever the settings are now', async () => {
    const u = await setup();
    await deps.db.update(users).set({ slicePrs: false }).where(eq(users.id, u.userId));
    const r = await cancelledRun(u);
    expect(await runRow(r.runId)).toMatchObject({ slicePrs: false, prSize: 'bigger' });
    await seedSandbox(deps, r.runId, { generation: 1, status: 'destroyed' });
    await deps.db
      .update(users)
      .set({ slicePrs: true, prSize: 'smaller' })
      .where(eq(users.id, u.userId));
    const res = await resumeRest(u, r.apiId);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().run).toMatchObject({ slicePrs: false, prSize: 'bigger' });
    expect(await runRow(r.runId)).toMatchObject({
      status: 'starting',
      slicePrs: false,
      prSize: 'bigger',
    });
  });

  it('a resume isn’t a recovery: the new main sandbox keeps the restart count', async () => {
    const u = await setup();
    const r = await cancelledRun(u);
    const { sandbox } = await seedSandbox(deps, r.runId, { generation: 1, status: 'destroyed' });
    await deps.db.update(sandboxes).set({ restarts: 1 }).where(eq(sandboxes.id, sandbox.id));
    expect((await resumeRest(u, r.apiId)).statusCode).toBe(200);
    const { rows } = await deps.pool.query<{ payload: SandboxJobPayload }>(
      `select j.payload from graphile_worker._private_jobs j where j.key = $1`,
      [`create_sandbox:${r.runId}:2`],
    );
    expect(rows[0]!.payload).toMatchObject({ generation: 2, keepRestarts: true });
    await createSandbox(rows[0]!.payload, deps);
    const [row] = await deps.db
      .select()
      .from(sandboxes)
      .where(and(eq(sandboxes.runId, r.runId), eq(sandboxes.generation, 2)));
    expect(row!.restarts).toBe(1);
  });

  describe('without the access it needs: refused like a start, still resumable', () => {
    /** Refused on both ways to resume with `code`; the run stays cancelled and resumable. */
    const refused = async (
      u: U,
      r: { apiId: string; runId: string },
      status: number,
      code: string,
      message: string,
    ) => {
      const res = await resumeRest(u, r.apiId);
      expect(res.statusCode, res.body).toBe(status);
      expect(res.json().error).toMatchObject({ code, message });
      expect((await resumeMcp(u, r.apiId)).error).toMatchObject({ code });
      expect((await runRow(r.runId)).status).toBe('cancelled');
      expect((await detail(u, r.apiId)).resumableUntil).not.toBeNull();
    };
    const settings = () => `${deps.config.APP_URL.replace(/\/$/, '')}/settings`;

    it('GitHub disconnected: github_not_connected; connected again, it resumes', async () => {
      const u = await setup();
      const r = await cancelledRun(u);
      const [conn] = await deps.db
        .delete(githubConnections)
        .where(eq(githubConnections.userId, u.userId))
        .returning();
      await refused(u, r, 403, 'github_not_connected', `Connect GitHub first at ${settings()}.`);
      await deps.db.insert(githubConnections).values(conn!);
      expect((await resumeRest(u, r.apiId)).statusCode).toBe(200);
    });

    it('GitHub rejects the token: github_revoked, and the connection shows it', async () => {
      const u = await setup();
      const r = await cancelledRun(u);
      deps.fakes.github.revokeToken(u.token);
      await refused(
        u,
        r,
        403,
        'github_revoked',
        `gx Cloud's GitHub access was revoked. Reconnect at ${settings()}.`,
      );
      const [conn] = await deps.db
        .select()
        .from(githubConnections)
        .where(eq(githubConnections.userId, u.userId));
      expect(conn!.status).toBe('revoked');
    });

    it('an api_key run without a valid key: claude_access_missing; with a key it resumes', async () => {
      const u = await setup();
      const r = await cancelledRun(u);
      await deps.db.update(runs).set({ accessMode: 'api_key' }).where(eq(runs.id, r.runId));
      const message = `Add your Anthropic API key at ${settings()}, then resume the run.`;
      await refused(u, r, 400, 'claude_access_missing', message);

      const { ciphertext, keyVersion } = deps.crypto.encrypt('sk-ant-test');
      await deps.db.insert(agentCredentials).values({
        userId: u.userId,
        provider: 'anthropic',
        ciphertext,
        encryptionKeyVersion: keyVersion,
        hint: 'test',
        status: 'invalid',
      });
      await refused(u, r, 400, 'claude_access_missing', message);
      await deps.db
        .update(agentCredentials)
        .set({ status: 'valid' })
        .where(eq(agentCredentials.userId, u.userId));
      expect((await resumeRest(u, r.apiId)).statusCode).toBe(200);
    });

    it('a run that can’t be resumed at all says that first', async () => {
      const u = await setup();
      const r = await cancelledRun(u, { checkpoint: false });
      await deps.db.delete(githubConnections).where(eq(githubConnections.userId, u.userId));
      expect((await resumeRest(u, r.apiId)).json().error.code).toBe('not_resumable');
    });
  });

  it('a published PR alone isn’t saved work: no checkpoint, "This run has no saved work to resume."', () => {
    const run = {
      status: 'cancelled',
      endReason: 'user_cancelled',
      endedAt: new Date(TEST_START_TIME),
      checkpointRef: null,
    };
    expect(resumeRefusal(run, [{ checkpointRef: null }], new Date(TEST_START_TIME))).toBe(
      'This run has no saved work to resume.',
    );
    expect(resumeRefusal(run, [{ checkpointRef: 'cp' }], new Date(TEST_START_TIME))).toBeNull();
  });

  it('refuses a run that isn’t cancelled: "This run isn\'t cancelled."', async () => {
    const u = await setup();
    const failed = await cancelledRun(u);
    await deps.db
      .update(runs)
      .set({ status: 'failed', endReason: 'internal_error' })
      .where(eq(runs.id, failed.runId));
    expect((await resumeRest(u, failed.apiId)).json().error.message).toBe(
      "This run isn't cancelled.",
    );
    const active = await startRun(u);
    const res = await resumeRest(u, active.apiId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: 'not_resumable',
      message: "This run isn't cancelled.",
    });
  });

  it('resumeRefusal accepts a run cancelled by the user or ai_unavailable; NOT_CANCELLED for the rest', () => {
    const now = new Date(TEST_START_TIME);
    const run = (status: string, endReason: string | null) => ({
      status,
      endReason,
      endedAt: now,
      checkpointRef: 'cp',
    });
    expect(resumeRefusal(run('cancelled', 'user_cancelled'), [], now)).toBeNull();
    expect(resumeRefusal(run('cancelled', 'ai_unavailable'), [], now)).toBeNull();
    for (const [status, reason] of [
      ['partial', 'ai_unavailable'],
      ['partial', null],
      ['cancelled', 'sign_in_timeout'],
      ['cancelled', null],
      ['failed', 'internal_error'],
    ] as const)
      expect(resumeRefusal(run(status, reason), [], now)).toBe("This run isn't cancelled.");
  });

  it('an ai_unavailable run resumes: the AI columns are cleared on the run and its sandboxes', async () => {
    const u = await setup();
    const r = await cancelledRun(u);
    const at = deps.clock.now();
    await deps.db
      .update(runs)
      .set({
        endReason: 'ai_unavailable',
        aiResetsAt: new Date(at.getTime() + 60 * MIN),
        waitingForAiSince: at,
      })
      .where(eq(runs.id, r.runId));
    const { sandbox } = await seedSandbox(deps, r.runId, { generation: 1, status: 'destroyed' });
    await deps.db
      .update(sandboxes)
      .set({ waitingForAiSince: at })
      .where(eq(sandboxes.id, sandbox.id));
    expect((await detail(u, r.apiId)).resumableUntil).toBe(
      new Date(at.getTime() + RESUME_WINDOW_MS).toISOString(),
    );

    const res = await resumeRest(u, r.apiId);
    expect(res.statusCode, res.body).toBe(200);
    expect(await runRow(r.runId)).toMatchObject({
      status: 'starting',
      endReason: null,
      aiResetsAt: null,
      waitingForAiSince: null,
    });
    const [row] = await deps.db.select().from(sandboxes).where(eq(sandboxes.id, sandbox.id));
    expect(row!.waitingForAiSince).toBeNull();
  });

  it('a partial run that ended ai_unavailable is still not resumable', async () => {
    const u = await setup();
    const r = await cancelledRun(u);
    await deps.db
      .update(runs)
      .set({ status: 'partial', endReason: 'ai_unavailable' })
      .where(eq(runs.id, r.runId));
    const res = await resumeRest(u, r.apiId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe("This run isn't cancelled.");
  });

  it('an out_of_hours run resumes at 29 days, is refused at 31 days, and resumableUntil is end + 30 days', async () => {
    const u = await setup();
    const early = await cancelledRun(u);
    const late = await cancelledRun(u);
    const endedAt = deps.clock.now();
    await deps.db
      .update(runs)
      .set({ endReason: 'out_of_hours' })
      .where(inArray(runs.id, [early.runId, late.runId]));
    const DAY = 24 * 60 * MIN;
    expect((await detail(u, early.apiId)).resumableUntil).toBe(
      new Date(endedAt.getTime() + 30 * DAY).toISOString(),
    );
    // The clock stays (the session would expire); the ends move back.
    const endedDaysAgo = (id: string, days: number) =>
      deps.db
        .update(runs)
        .set({ endedAt: new Date(endedAt.getTime() - days * DAY) })
        .where(eq(runs.id, id));
    await endedDaysAgo(early.runId, 29);
    await endedDaysAgo(late.runId, 31);
    expect((await resumeRest(u, early.apiId)).statusCode).toBe(200);
    const res = await resumeRest(u, late.apiId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: 'not_resumable',
      message: 'This run was cancelled more than 30 days ago.',
    });
  });

  it('a user_cancelled run is refused after 8 days', async () => {
    const u = await setup();
    const r = await cancelledRun(u);
    deps.clock.advance(8 * 24 * 60 * MIN);
    const res = await resumeRest(u, r.apiId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe('This run was cancelled more than 7 days ago.');
  });

  it('resumes at 7 days − 1 minute, and refuses at 7 days + 1 minute', async () => {
    const u = await setup();
    const early = await cancelledRun(u);
    const late = await cancelledRun(u);
    deps.clock.advance(RESUME_WINDOW_MS - MIN);
    expect((await resumeRest(u, early.apiId)).statusCode).toBe(200);
    deps.clock.advance(2 * MIN);
    const res = await resumeRest(u, late.apiId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: 'not_resumable',
      message: 'This run was cancelled more than 7 days ago.',
    });
  });

  it('refuses a run with no saved work: "This run has no saved work to resume."', async () => {
    const u = await setup();
    const r = await cancelledRun(u, { checkpoint: false });
    const res = await resumeRest(u, r.apiId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: 'not_resumable',
      message: 'This run has no saved work to resume.',
    });
    expect((await runRow(r.runId)).status).toBe('cancelled');
  });

  it('MCP resume_run: { run: { id, status } }, and the same not_resumable error', async () => {
    const u = await setup();
    const r = await cancelledRun(u);
    const ok = await resumeMcp(u, r.apiId);
    expect(ok.error).toBeUndefined();
    expect(ok.result.structuredContent).toEqual({
      run: { id: r.apiId, status: 'starting' },
    });
    const again = await resumeMcp(u, r.apiId);
    expect(again.error).toMatchObject({
      code: 'not_resumable',
      message: "This run isn't cancelled.",
    });
  });

  it('is free: writes no usage_ledger row', async () => {
    const u = await setup();
    const r = await cancelledRun(u);
    expect((await resumeRest(u, r.apiId)).statusCode).toBe(200);
    const ledger = await deps.db
      .select()
      .from(usageLedger)
      .where(eq(usageLedger.runId, r.runId));
    expect(ledger).toEqual([]);
  });

  it('reopens the slice the cancel stopped with its checkpoint; a published slice stays as it is', async () => {
    const u = await setup();
    const r = await startRun(u);
    await deps.db
      .update(runs)
      .set({ status: 'running', computeCountingSince: deps.clock.now(), computeUsedMs: 30 * MIN })
      .where(eq(runs.id, r.runId));
    const [rr] = await deps.db.select().from(runRepos).where(eq(runRepos.runId, r.runId));
    const [s1] = await deps.db
      .insert(slices)
      .values({ runId: r.runId, seq: 1, title: 'S1', summary: 's1', state: 'passed' })
      .returning();
    const [s2] = await deps.db
      .insert(slices)
      .values({
        runId: r.runId,
        seq: 2,
        title: 'S2',
        summary: 's2',
        parentSliceId: s1!.id,
        state: 'running',
        checkpointRef: `runs/${r.runId}/slices/2/checkpoint.tar.gz`,
      })
      .returning();
    await deps.db.insert(sliceRepos).values([
      {
        sliceId: s1!.id,
        runRepoId: rr!.id,
        headBranch: 'gx/r-s1',
        baseRef: 'main',
        prNumber: 5,
        prUrl: 'https://github.com/x/pull/5',
        prState: 'ready',
        publishState: 'published',
        bundleKey: 'b1',
      },
      { sliceId: s2!.id, runRepoId: rr!.id, headBranch: 'gx/r-s2', baseRef: 'gx/r-s1' },
    ]);
    await deps.db.insert(tasks).values([
      { runId: r.runId, runRepoId: rr!.id, sliceId: s1!.id, seq: 1, engineTaskId: 't1', title: 'T1', spec: 's', provider: 'claude', state: 'merged' },
      { runId: r.runId, runRepoId: rr!.id, sliceId: s2!.id, seq: 2, engineTaskId: 't2', title: 'T2', spec: 's', provider: 'claude', state: 'merged' },
      { runId: r.runId, runRepoId: rr!.id, sliceId: s2!.id, seq: 3, engineTaskId: 't3', title: 'T3', spec: 's', provider: 'claude', state: 'running' },
    ]);
    await seedSandbox(deps, r.runId, { job: 'slice', sliceId: s2!.id, status: 'running' });

    const cancel = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${r.apiId}/cancel`,
      headers: { cookie: u.cookie },
    });
    expect(cancel.json().run.status).toBe('opening_prs');
    // The slice sandbox wrapped up: slice 2 failed, its draft is published, the run ended.
    await deps.db
      .update(slices)
      .set({ state: 'failed', failureReason: 'The run stopped before the slice finished.' })
      .where(eq(slices.id, s2!.id));
    await deps.db
      .update(tasks)
      .set({ state: 'not_done' })
      .where(and(eq(tasks.runId, r.runId), eq(tasks.seq, 3)));
    await deps.db
      .update(sliceRepos)
      .set({ prNumber: 6, prState: 'draft', publishState: 'published', bundleKey: 'b2' })
      .where(eq(sliceRepos.sliceId, s2!.id));
    await deps.db
      .update(sandboxes)
      .set({ status: 'destroyed' })
      .where(eq(sandboxes.runId, r.runId));
    await deps.db
      .update(runs)
      .set({ status: 'cancelled', endReason: 'user_cancelled', endedAt: deps.clock.now(), computeCountingSince: null })
      .where(eq(runs.id, r.runId));

    expect((await detail(u, r.apiId)).resumableUntil).toBe(
      new Date(deps.clock.now().getTime() + RESUME_WINDOW_MS).toISOString(),
    );
    expect((await resumeRest(u, r.apiId)).statusCode).toBe(200);

    const after = await deps.db.select().from(slices).where(eq(slices.runId, r.runId));
    expect(after.find((s) => s.seq === 1)).toMatchObject({ state: 'passed' });
    expect(after.find((s) => s.seq === 2)).toMatchObject({
      state: 'pending',
      failureReason: null,
      checkpointRef: `runs/${r.runId}/slices/2/checkpoint.tar.gz`,
    });
    const srs = await deps.db.select().from(sliceRepos).where(eq(sliceRepos.runRepoId, rr!.id));
    expect(srs.find((x) => x.sliceId === s1!.id)).toMatchObject({ prNumber: 5, prState: 'ready', publishState: 'published' });
    // The draft keeps its PR: it is updated in place once the slice passes.
    expect(srs.find((x) => x.sliceId === s2!.id)).toMatchObject({ prNumber: 6, prState: 'draft' });
    const taskRows = await deps.db.select().from(tasks).where(eq(tasks.runId, r.runId));
    expect(taskRows.map((t) => [t.seq, t.state]).sort()).toEqual([
      [1, 'merged'],
      [2, 'merged'],
      [3, 'not_started'],
    ]);
    // The remaining budget: the compute used so far is kept.
    expect((await runRow(r.runId)).computeUsedMs).toBe(30 * MIN);
  });

  it('resumableUntil: set while resumable, null for an active run, past 7 days, or with no saved work', async () => {
    const u = await setup();
    const r = await cancelledRun(u);
    const until = new Date(TEST_START_TIME.getTime() + RESUME_WINDOW_MS).toISOString();
    expect((await detail(u, r.apiId)).resumableUntil).toBe(until);
    const status = await mcpCall(app, u.key, 'get_run_status', { runId: r.apiId });
    expect(status.result.structuredContent.run.resumableUntil).toBe(until);

    const other = await setup();
    const bare = await cancelledRun(other, { checkpoint: false });
    expect((await detail(other, bare.apiId)).resumableUntil).toBeNull();
    const active = await startRun(other);
    expect((await detail(other, active.apiId)).resumableUntil).toBeNull();
    deps.clock.advance(RESUME_WINDOW_MS + MIN);
    expect((await detail(u, r.apiId)).resumableUntil).toBeNull();
  });
});

describe('resume and the start limits (R4.6)', () => {
  const HOUR = 3_600_000;
  /** What `start_run` answers for the user as they are now. */
  const startError = async (u: U) =>
    (
      await mcpCall(app, u.key, 'start_run', {
        prd: '# Resume me\n',
        repos: [{ fullName: u.repo }],
        accessMode: 'subscription',
      })
    ).error;
  const limitNotes = (u: U) =>
    deps.db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, u.userId),
          eq(notifications.kind, 'no_balance'),
        ),
      );

  it('active_run_limit: with 3 active runs (Free) the resume is refused like a start, 409', async () => {
    const u = await setup();
    const r = await cancelledRun(u);
    for (let i = 0; i < 3; i++) await startRun(u);
    const res = await resumeRest(u, r.apiId);
    expect(res.statusCode).toBe(409);
    const error = res.json().error;
    expect(error).toMatchObject({
      code: 'active_run_limit',
      message:
        "You have 3 active runs, the Free plan's limit. Cancel one or wait for one to end before starting another.",
    });
    expect(await startError(u)).toEqual(error);
    expect((await resumeMcp(u, r.apiId)).error).toEqual(error);
    expect((await runRow(r.runId)).status).toBe('cancelled');
  });

  it('the cancelled run itself doesn’t count: with 2 other active runs it resumes', async () => {
    const u = await setup();
    const r = await cancelledRun(u);
    await startRun(u);
    await startRun(u);
    const res = await resumeRest(u, r.apiId);
    expect(res.statusCode, res.body).toBe(200);
    expect((await runRow(r.runId)).status).toBe('starting');
  });

  /** Gives `u` a grant of `ms` (a user set up with `grantHours: 0` has none). */
  const grant = (u: U, ms: number, kind: 'trial' | 'admin' = 'admin') =>
    withTx(deps.db, (tx) => addGrant(tx, u.userId, { kind, ms }, deps.clock.now()));

  it('no_hours with no grant: 429 with the Connect GitHub message, and one no_balance notification', async () => {
    const u = await setup();
    const r = await cancelledRun(u);
    await deps.db.delete(hourGrants).where(eq(hourGrants.userId, u.userId));
    const res = await resumeRest(u, r.apiId);
    expect(res.statusCode).toBe(429);
    const error = res.json().error;
    expect(error).toMatchObject({
      code: 'no_hours',
      message: 'Connect GitHub to get your 10 free working hours.',
      details: { leftMs: 0, contactEmail: CONTACT_EMAIL, trial: 'none' },
    });
    expect(await limitNotes(u)).toHaveLength(1);
    expect(await startError(u)).toEqual(error);
    expect(
      (await resumeRest(u, r.apiId, { acceptLowHours: true })).statusCode,
    ).toBe(429);
    expect(await limitNotes(u)).toHaveLength(1);
    expect((await runRow(r.runId)).status).toBe('cancelled');
  });

  it('no_hours with the grants used up: 429 with the email message', async () => {
    const u = await setup({ grantHours: 0 });
    await grant(u, 8 * HOUR, 'trial');
    const r = await cancelledRun(u);
    await seedHours(deps, { userId: u.userId, id: r.runId }, 8 * HOUR);
    const res = await resumeRest(u, r.apiId);
    expect(res.statusCode).toBe(429);
    const error = res.json().error;
    expect(error).toMatchObject({
      code: 'no_hours',
      message: `You have no working hours left. Need more hours? Email ${CONTACT_EMAIL}.`,
      details: { leftMs: 0, contactEmail: CONTACT_EMAIL, trial: 'active' },
    });
    expect(await startError(u)).toEqual(error);
    expect((await runRow(r.runId)).status).toBe('cancelled');
  });

  it('low_hours with 30 min left: 409 with the start’s message; acceptLowHours resumes it', async () => {
    const u = await setup({ grantHours: 0 });
    await grant(u, 8 * HOUR);
    const r = await cancelledRun(u);
    await seedHours(deps, { userId: u.userId, id: r.runId }, 8 * HOUR - 30 * MIN);
    const res = await resumeRest(u, r.apiId);
    expect(res.statusCode).toBe(409);
    const error = res.json().error;
    expect(error).toMatchObject({
      code: 'low_hours',
      message: expect.stringContaining('You have 30 min of working time left.'),
      details: { leftMs: 30 * MIN, activeRuns: [] },
    });
    expect(error.details).not.toHaveProperty('resetsAt');
    // The start's message, naming the tool to call again: resume_run, not start_run.
    expect(error.message).toContain('call resume_run again with acceptLowHours: true.');
    const started = await startError(u);
    expect(started).toEqual({
      ...error,
      message: error.message.replace('call resume_run again', 'call start_run again'),
    });
    expect((await resumeMcp(u, r.apiId)).error).toEqual(error);
    expect((await runRow(r.runId)).status).toBe('cancelled');

    const ok = await resumeRest(u, r.apiId, { acceptLowHours: true });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await runRow(r.runId)).status).toBe('starting');
  });

  it('the internal plan resumes without any grant', async () => {
    const u = await setup({ grantHours: 0 });
    await deps.db.update(users).set({ plan: 'internal' }).where(eq(users.id, u.userId));
    const r = await cancelledRun(u);
    expect((await resumeRest(u, r.apiId)).statusCode).toBe(200);
  });

  it('MCP resume_run with acceptLowHours: true resumes at low hours', async () => {
    const u = await setup({ grantHours: 0 });
    await grant(u, 8 * HOUR);
    const r = await cancelledRun(u);
    await seedHours(deps, { userId: u.userId, id: r.runId }, 7.5 * HOUR);
    const ok = await resumeMcp(u, r.apiId, { acceptLowHours: true });
    expect(ok.error).toBeUndefined();
    expect(ok.result.structuredContent.run.status).toBe('starting');
  });

  it('the run is checked first: an uncancelled run is not_resumable even at the limit', async () => {
    const u = await setup();
    const a = await startRun(u);
    await seedHours(deps, { userId: u.userId, id: a.runId }, 8 * HOUR);
    const res = await resumeRest(u, a.apiId);
    expect(res.json().error.code).toBe('not_resumable');
  });
});

describe('resumed run, nobody signs in (sign-in timeout)', () => {
  /** A cancelled run with a merged task, resumed and now signing in with a 30-minute window. */
  async function resumedSigningIn(u: U) {
    const r = await cancelledRun(u);
    const [rr] = await deps.db.select().from(runRepos).where(eq(runRepos.runId, r.runId));
    await deps.db.insert(tasks).values({
      runId: r.runId,
      runRepoId: rr!.id,
      seq: 1,
      engineTaskId: 't1',
      title: 'T1',
      spec: 's',
      provider: 'claude',
      state: 'merged',
    });
    expect((await resumeRest(u, r.apiId)).statusCode).toBe(200);
    await signingIn(r.runId);
    return r;
  }
  const signingIn = (runId: string) =>
    deps.db.transaction((tx) =>
      moveRun(tx, runId, 'signing_in', {
        signInUrl: 'https://claude.ai/oauth/authorize?x=1',
        signInExpiresAt: new Date(deps.clock.now().getTime() + 30 * MIN),
      }),
    );

  it('cancels the run again (user_cancelled), not refunded, and it can be resumed again', async () => {
    const u = await setup();
    const r = await resumedSigningIn(u);
    deps.clock.advance(30 * MIN);
    await checkDeadlines(deps);
    expect(await runRow(r.runId)).toMatchObject({
      status: 'cancelled',
      endReason: 'user_cancelled',
      endDetail: RESUME_SIGN_IN_TIMEOUT_DETAIL,
    });
    expect(await isHoursRefunded(deps, r.runId)).toBe(false);
    expect((await resumeRest(u, r.apiId)).statusCode).toBe(200);
  });

  it('a resumed run that signed in and later times out signing in again ends sign_in_timeout, refunded', async () => {
    const u = await setup();
    const r = await resumedSigningIn(u);
    await deps.db.transaction(async (tx) => {
      await moveRun(tx, r.runId, 'running');
      await moveRun(tx, r.runId, 'recovering');
    });
    await signingIn(r.runId);
    deps.clock.advance(30 * MIN);
    await checkDeadlines(deps);
    expect(await runRow(r.runId)).toMatchObject({
      status: 'cancelled',
      endReason: 'sign_in_timeout',
    });
    expect(await isHoursRefunded(deps, r.runId)).toBe(true);
  });
});

describe('resumed run and the day\'s hours', () => {
  const HOUR = 60 * MIN;
  const setRunning = (runId: string) =>
    deps.db.update(runs).set({ status: 'running' }).where(eq(runs.id, runId));
  const yesterday = () =>
    new Date(deps.clock.now().getTime() - 24 * HOUR).toISOString().slice(0, 10);

  /** A run that worked 30 min today and 1 h yesterday, cancelled with no merged task: refunded. */
  async function refundedCancel(u: U) {
    const r = await startRun(u);
    await setRunning(r.runId);
    const run = { userId: u.userId, id: r.runId };
    await seedHours(deps, run, HOUR, yesterday());
    await seedHours(deps, run, 30 * MIN);
    await deps.db.transaction((tx) =>
      endRun(tx, deps, r.runId, {
        status: 'cancelled',
        endReason: 'user_cancelled',
        patch: {
          cancelRequestedAt: deps.clock.now(),
          checkpointRef: `runs/${r.runId}/checkpoint.tar.gz`,
        },
      }),
    );
    expect(await isHoursRefunded(deps, r.runId)).toBe(true);
    return r;
  }

  it('counts again after a refunded cancel: today\'s row and new stretches spend the budget, older days stay refunded', async () => {
    const u = await setup();
    await seedGrant(deps, u.userId, 8 * HOUR);
    const r = await refundedCancel(u);
    expect((await balanceOf(deps.db, u.userId, deps.clock.now())).usedMs).toBe(0);
    expect((await resumeRest(u, r.apiId)).statusCode).toBe(200);
    expect(await isHoursRefunded(deps, r.runId)).toBe(false);
    await setRunning(r.runId);
    await deps.db.transaction(async (tx) => {
      expect(await startCounting(tx, r.runId, deps.clock.now())).toBe(true);
    });
    deps.clock.advance(HOUR);
    expect((await balanceOf(deps.db, u.userId, deps.clock.now())).usedMs).toBe(
      90 * MIN,
    );
    await deps.db.transaction((tx) => stopCounting(tx, r.runId, deps.clock.now()));
    const rows = await deps.db.select().from(usageDays).where(eq(usageDays.runId, r.runId));
    const byDay = Object.fromEntries(rows.map((x) => [x.day, x]));
    expect(byDay[yesterday()]).toMatchObject({ ms: HOUR, refundReason: 'user_cancelled' });
    expect(byDay[deps.clock.now().toISOString().slice(0, 10)]).toMatchObject({
      ms: 90 * MIN,
      refundedAt: null,
    });
    expect((await balanceOf(deps.db, u.userId, deps.clock.now())).usedMs).toBe(
      90 * MIN,
    );
  });

  it('checks the balance with today\'s refunded hours counted again: refused when they use it up, and still refunded', async () => {
    const u = await setup();
    const r = await refundedCancel(u); // 30 min today, given back.
    await seedGrant(deps, u.userId, 20 * MIN);
    const res = await resumeRest(u, r.apiId, { acceptLowHours: true });
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('no_hours');
    expect((await runRow(r.runId)).status).toBe('cancelled');
    expect(await isHoursRefunded(deps, r.runId)).toBe(true);
    expect((await balanceOf(deps.db, u.userId, deps.clock.now())).leftMs).toBe(20 * MIN);

    // 80 min left, 50 once the 30 count again: under an hour, so the user is asked first.
    await seedGrant(deps, u.userId, 80 * MIN);
    const low = await resumeRest(u, r.apiId);
    expect(low.statusCode).toBe(409);
    expect(low.json().error).toMatchObject({ code: 'low_hours', details: { leftMs: 50 * MIN } });
    expect((await resumeRest(u, r.apiId, { acceptLowHours: true })).statusCode).toBe(200);
  });

  it('out of hours after a resume, it does not count and no hard_stop is sent', async () => {
    const u = await setup();
    await seedGrant(deps, u.userId, 8 * HOUR);
    const r = await startRun(u);
    await setRunning(r.runId);
    await deps.db.transaction((tx) => startCounting(tx, r.runId, deps.clock.now()));
    deps.clock.advance(10 * MIN);
    await deps.db.transaction((tx) =>
      endRun(tx, deps, r.runId, {
        status: 'cancelled',
        endReason: 'user_cancelled',
        patch: {
          cancelRequestedAt: deps.clock.now(),
          checkpointRef: `runs/${r.runId}/checkpoint.tar.gz`,
        },
      }),
    );
    deps.clock.advance(MIN);
    // Resumed with hours left (R4.6 refuses a resume at 0 h), then another run uses the rest.
    const other = await startRun(u);
    expect((await resumeRest(u, r.apiId)).statusCode).toBe(200);
    await seedHours(deps, { userId: u.userId, id: other.runId }, 8 * HOUR);
    await setRunning(r.runId);
    await deps.db.transaction(async (tx) => {
      expect(await startCounting(tx, r.runId, deps.clock.now())).toBe(false);
    });
    const stops = await deps.db
      .select()
      .from(runnerCommands)
      .where(and(eq(runnerCommands.runId, r.runId), eq(runnerCommands.type, 'hard_stop')));
    expect(stops).toHaveLength(0);
  });
});
