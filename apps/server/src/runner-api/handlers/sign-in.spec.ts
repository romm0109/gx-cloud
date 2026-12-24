import { notifications, runEvents, runs } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import { getRunDetail } from '../../modules/runs/service.js';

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

let seq = 0;
const URL = 'https://claude.ai/oauth/authorize?code=true&state=abc';

async function signingIn(provider: 'claude' | 'codex' = 'claude') {
  const seeded = await seedRun(deps, { accessMode: 'subscription', provider });
  const { token } = await seedSandbox(deps, seeded.run.id);
  const res = await app.inject({
    method: 'POST',
    url: '/runner/v1/hello',
    headers: { authorization: `Bearer ${token}` },
    payload: { generation: 1 },
  });
  expect(res.statusCode, res.body).toBe(200);
  return { ...seeded, token };
}

async function send(token: string, events: unknown[]) {
  const res = await app.inject({
    method: 'POST',
    url: '/runner/v1/events',
    headers: { authorization: `Bearer ${token}` },
    payload: { seq: ++seq, events },
  });
  expect(res.statusCode, res.body).toBe(200);
}

const runOf = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const noticesOf = async (runId: string) =>
  (
    await deps.db
      .select()
      .from(notifications)
      .where(eq(notifications.runId, runId))
  ).filter((n) => n.kind === 'sign_in_needed');
const eventsOf = async (runId: string, type: string) =>
  (
    await deps.db.select().from(runEvents).where(eq(runEvents.runId, runId))
  ).filter((e) => e.type === type);

const CODEX_URL = 'https://auth.openai.com/codex/device';

describe('sign_in_url on a Codex run', () => {
  it('saves the newest link and user code, notifies once with the code, and clears both on signed_in', async () => {
    const r = await signingIn('codex');
    await send(r.token, [
      { type: 'sign_in_url', url: CODEX_URL, userCode: 'ABCD-1234' },
    ]);
    await send(r.token, [
      { type: 'sign_in_url', url: `${CODEX_URL}?n=2`, userCode: 'WXYZ-98765' },
    ]);
    expect(await runOf(r.run.id)).toMatchObject({
      signInUrl: `${CODEX_URL}?n=2`,
      signInUserCode: 'WXYZ-98765',
    });
    const detail = await getRunDetail(
      deps,
      r.user.id,
      toApiId('run', r.run.id),
    );
    expect(detail.signIn).toMatchObject({
      url: `${CODEX_URL}?n=2`,
      userCode: 'WXYZ-98765',
      reason: 'start',
    });
    const notices = await noticesOf(r.run.id);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toBe(
      `${r.run.title}: sign in to Codex with your ChatGPT account and enter the code ABCD-1234 to start the run.`,
    );
    expect(notices[0]!.text).not.toContain('Claude');

    await send(r.token, [{ type: 'signed_in' }]);
    expect(await runOf(r.run.id)).toMatchObject({
      signInUrl: null,
      signInUserCode: null,
    });
    // Signed in: the "Needs you" item closes.
    expect((await noticesOf(r.run.id)).map((n) => n.readAt)).toEqual([
      deps.clock.now(),
    ]);
  });

  it('ignores a Claude link or a link without a valid code on a Codex run, and a code on a Claude run', async () => {
    const r = await signingIn('codex');
    await send(r.token, [
      { type: 'sign_in_url', url: URL },
      { type: 'sign_in_url', url: CODEX_URL },
      { type: 'sign_in_url', url: CODEX_URL, userCode: 'not a code' },
    ]);
    expect(await runOf(r.run.id)).toMatchObject({
      signInUrl: null,
      signInUserCode: null,
    });
    const c = await signingIn('claude');
    await send(c.token, [
      { type: 'sign_in_url', url: CODEX_URL, userCode: 'ABCD-1234' },
      { type: 'sign_in_url', url: URL, userCode: 'ABCD-1234' },
    ]);
    expect(await runOf(c.run.id)).toMatchObject({
      signInUrl: URL,
      signInUserCode: null,
    });
  });
});

describe('sign_in_url', () => {
  it('starts the 30-minute window at the first link, not at hello; a later link doesn’t move it', async () => {
    const r = await signingIn();
    let run = await runOf(r.run.id);
    expect(run.status).toBe('signing_in');
    expect(run.signInExpiresAt).toBeNull();
    expect(run.signInLinkDueAt).toEqual(
      new Date(TEST_START_TIME.getTime() + 10 * 60_000),
    );
    const before = await getRunDetail(deps, r.user.id, toApiId('run', r.run.id));
    expect(before.signIn).toMatchObject({ url: null, expiresAt: null });

    deps.clock.advance(3 * 60_000);
    await send(r.token, [{ type: 'sign_in_url', url: URL }]);
    run = await runOf(r.run.id);
    const first = new Date(TEST_START_TIME.getTime() + 33 * 60_000);
    expect(run.signInExpiresAt).toEqual(first);

    deps.clock.advance(5 * 60_000);
    await send(r.token, [{ type: 'sign_in_url', url: `${URL}&again=1` }]);
    run = await runOf(r.run.id);
    expect(run.signInUrl).toBe(`${URL}&again=1`);
    expect(run.signInExpiresAt).toEqual(first);
  });

  it('says on the Activity feed when a link was refused', async () => {
    const r = await signingIn();
    await send(r.token, [{ type: 'sign_in_url', url: 'https://evil.example/x' }]);
    const lines = (await eventsOf(r.run.id, 'run.progress')).map(
      (e) => (e.data as { message: string }).message,
    );
    expect(lines).toContain(
      "The sign-in link couldn't be shown (it pointed to an unexpected address)",
    );
    expect((await runOf(r.run.id)).signInExpiresAt).toBeNull();
  });

  it('saves the link, records it and notifies the user once', async () => {
    const r = await signingIn();
    await send(r.token, [{ type: 'sign_in_url', url: URL }]);
    await send(r.token, [{ type: 'sign_in_url', url: `${URL}&again=1` }]);
    expect((await runOf(r.run.id)).signInUrl).toBe(`${URL}&again=1`);
    expect(
      (await eventsOf(r.run.id, 'run.sign_in_url')).map((e) => e.data),
    ).toEqual([{ url: URL }, { url: `${URL}&again=1` }]);
    const notices = await noticesOf(r.run.id);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      userId: r.user.id,
      dedupeKey: `sign_in_needed:${r.run.id}:1`,
      text: `${r.run.title}: sign in to your Claude subscription to start the run.`,
      href: `/runs/${toApiId('run', r.run.id)}`,
    });

    const detail = await getRunDetail(
      deps,
      r.user.id,
      toApiId('run', r.run.id),
    );
    expect(detail.signIn).toEqual({
      url: `${URL}&again=1`,
      userCode: null,
      expiresAt: new Date(
        TEST_START_TIME.getTime() + 30 * 60_000,
      ).toISOString(),
      reason: 'start',
    });
  });

  it('ignores a link that isn’t https on a Claude host, or a run that isn’t signing in', async () => {
    const r = await signingIn();
    for (const url of [
      'http://claude.ai/x',
      'https://evil.example/x',
      'https://claude.ai.evil.example/x',
      'javascript:alert(1)',
    ]) {
      await send(r.token, [{ type: 'sign_in_url', url }]);
    }
    expect((await runOf(r.run.id)).signInUrl).toBeNull();
    expect(await noticesOf(r.run.id)).toEqual([]);

    const k = await seedRun(deps, { accessMode: 'api_key' });
    const { token } = await seedSandbox(deps, k.run.id);
    await app.inject({
      method: 'POST',
      url: '/runner/v1/hello',
      headers: { authorization: `Bearer ${token}` },
      payload: { generation: 1 },
    });
    await send(token, [{ type: 'sign_in_url', url: URL }]);
    expect((await runOf(k.run.id)).signInUrl).toBeNull();
  });
});

describe('signed_in', () => {
  it('moves the run to setting_up, clears the link and starts no compute yet', async () => {
    const r = await signingIn();
    await send(r.token, [{ type: 'sign_in_url', url: URL }]);
    deps.clock.advance(4 * 60_000);
    await send(r.token, [{ type: 'signed_in' }]);
    const run = await runOf(r.run.id);
    expect(run).toMatchObject({
      status: 'setting_up',
      signInUrl: null,
      signInExpiresAt: null,
      computeUsedMs: 0,
    });
    expect(run.computeCountingSince).toBeNull();
    const detail = await getRunDetail(
      deps,
      r.user.id,
      toApiId('run', r.run.id),
    );
    expect(detail.signIn).toBeNull();
  });

  it('is ignored unless the run is signing in', async () => {
    const k = await seedRun(deps, { accessMode: 'api_key' });
    const { token } = await seedSandbox(deps, k.run.id);
    await app.inject({
      method: 'POST',
      url: '/runner/v1/hello',
      headers: { authorization: `Bearer ${token}` },
      payload: { generation: 1 },
    });
    await deps.db
      .update(runs)
      .set({ status: 'planning' })
      .where(eq(runs.id, k.run.id));
    await send(token, [{ type: 'signed_in' }]);
    expect((await runOf(k.run.id)).status).toBe('planning');
  });
});

describe('a recovered sandbox', () => {
  it('signs in again, with reason recovery, and stops compute meanwhile', async () => {
    const r = await seedRun(deps, {
      accessMode: 'subscription',
      status: 'recovering',
    });
    const counting = new Date(TEST_START_TIME.getTime() - 10 * 60_000);
    await deps.db
      .update(runs)
      .set({
        computeUsedMs: 60_000,
        computeCountingSince: counting,
        recoveryCount: 1,
      })
      .where(eq(runs.id, r.run.id));
    await seedSandbox(deps, r.run.id, { generation: 1, status: 'lost' });
    const { token } = await seedSandbox(deps, r.run.id, { generation: 2 });
    const res = await app.inject({
      method: 'POST',
      url: '/runner/v1/hello',
      headers: { authorization: `Bearer ${token}` },
      payload: { generation: 2 },
    });
    expect(res.statusCode, res.body).toBe(200);

    const run = await runOf(r.run.id);
    expect(run.status).toBe('signing_in');
    // The 30-minute window starts at the first link (run-retry PRD §7.11).
    expect(run.signInExpiresAt).toBeNull();
    expect(run.signInLinkDueAt).toEqual(
      new Date(TEST_START_TIME.getTime() + 10 * 60_000),
    );
    expect(run.computeCountingSince).toBeNull();
    expect(run.computeUsedMs).toBe(60_000 + 10 * 60_000);
    const status = await eventsOf(r.run.id, 'run.status');
    expect(status.at(-1)!.data).toEqual({
      from: 'recovering',
      to: 'signing_in',
      reason: 'recovery',
    });

    await send(token, [{ type: 'sign_in_url', url: URL }]);
    expect((await noticesOf(r.run.id)).map((n) => n.dedupeKey)).toEqual([
      `sign_in_needed:${r.run.id}:2`,
    ]);
    const detail = await getRunDetail(
      deps,
      r.user.id,
      toApiId('run', r.run.id),
    );
    expect(detail.signIn?.reason).toBe('recovery');
  });
});
