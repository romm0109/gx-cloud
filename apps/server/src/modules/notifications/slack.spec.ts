import {
  notificationDeliveries,
  slackConnections,
  withTx,
} from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  runJobsUntilIdle,
  signUpAndLogIn,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { notify, type NotifyInput } from './service.js';
import { SLACK_TEST_MESSAGE } from './slack-routes.js';

let deps: TestDeps;
let app: FastifyInstance;

beforeAll(async () => {
  deps = await createTestDeps({ config: { SLACK_ENABLED: true } });
  app = await buildApp(deps);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await deps?.close();
});

beforeEach(() => deps.fakes.slack.clear());

const WEBHOOK = 'https://hooks.slack.com/services/T000/B000/XXXXabc123';

let keyCounter = 0;
const input = (
  userId: string,
  over: Partial<NotifyInput> = {},
): NotifyInput => ({
  userId,
  kind: 'pr_ready',
  dedupeKey: `pr_ready:slack:${++keyCounter}`,
  text: 'PR ready for acme/api',
  href: '/runs/run_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b',
  ...over,
});

const doNotify = (i: NotifyInput) =>
  withTx(deps.db, (tx) => notify(tx, deps, i));
const slackDeliveries = (notificationId: string) =>
  deps.db
    .select()
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.notificationId, notificationId))
    .then((ds) => ds.filter((d) => d.channel === 'slack'));
const rowOf = (userId: string) =>
  deps.db
    .select()
    .from(slackConnections)
    .where(eq(slackConnections.userId, userId));

const connect = (cookie: string, webhookUrl: string) =>
  app.inject({
    method: 'PUT',
    url: '/api/v1/settings/slack',
    headers: { cookie },
    payload: { webhookUrl },
  });
const enableSlack = (cookie: string) =>
  app.inject({
    method: 'PUT',
    url: '/api/v1/settings/notifications',
    headers: { cookie },
    payload: { kind: 'pr_ready', channel: 'slack', enabled: true },
  });

describe('SLACK_ENABLED=true', () => {
  it('reports features.slack: true in GET /api/v1/settings', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await app.inject({ method: 'GET', url: '/api/v1/settings', headers: { cookie } });
    expect(res.json().features).toEqual({ slack: true, codex: false });
  });
});

describe('PUT /api/v1/settings/slack', () => {
  it('refuses a URL that is not an incoming webhook, storing nothing', async () => {
    const { userId, cookie } = await signUpAndLogIn(app, deps);
    for (const url of [
      'https://example.com/hook',
      'http://hooks.slack.com/services/T/B/x',
      'nope',
    ]) {
      const res = await connect(cookie, url);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('invalid_slack_webhook');
      expect(res.body).not.toContain(url);
    }
    expect(deps.fakes.slack.sent).toHaveLength(0);
    expect(await rowOf(userId)).toHaveLength(0);
  });

  it('answers slack_webhook_failed when the test message fails, storing nothing', async () => {
    const { userId, cookie } = await signUpAndLogIn(app, deps);
    deps.fakes.slack.failWith = new Error('slack_http_404: no_service');
    const res = await connect(cookie, WEBHOOK);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('slack_webhook_failed');
    expect(res.body).not.toContain(WEBHOOK);
    expect(await rowOf(userId)).toHaveLength(0);
  });

  it('sends a test message, stores the URL encrypted and returns only a hint', async () => {
    const { userId, cookie } = await signUpAndLogIn(app, deps);
    const res = await connect(cookie, WEBHOOK);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      connected: true,
      hint: '…abc123',
      channelName: null,
      connectedAt: deps.clock.now().toISOString(),
    });
    expect(deps.fakes.slack.sent).toEqual([
      { webhookUrl: WEBHOOK, text: SLACK_TEST_MESSAGE },
    ]);

    const [row] = await rowOf(userId);
    expect(row).toBeDefined();
    expect(row!.ciphertext.toString('utf8')).not.toContain(WEBHOOK);
    expect(row!.ciphertext.toString('utf8')).not.toContain('XXXXabc123');

    const get = await app.inject({
      method: 'GET',
      url: '/api/v1/settings/slack',
      headers: { cookie },
    });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toMatchObject({ connected: true, hint: '…abc123' });
    expect(get.body).not.toContain(WEBHOOK);
  });

  it('GET answers connected: false without a connection, and 401 without a session', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const get = await app.inject({
      method: 'GET',
      url: '/api/v1/settings/slack',
      headers: { cookie },
    });
    expect(get.json()).toEqual({ connected: false });
    const anon = await app.inject({
      method: 'GET',
      url: '/api/v1/settings/slack',
    });
    expect(anon.statusCode).toBe(401);
  });
});

describe('Slack deliveries', () => {
  it('is off by default after connecting; once enabled, posts text and link exactly once', async () => {
    const { userId, cookie } = await signUpAndLogIn(app, deps);
    await connect(cookie, WEBHOOK);
    deps.fakes.slack.clear();

    const off = await doNotify(input(userId));
    expect(await slackDeliveries(off!.notificationId)).toHaveLength(0);

    expect((await enableSlack(cookie)).statusCode).toBe(200);
    const i = input(userId);
    const on = await doNotify(i);
    expect(await slackDeliveries(on!.notificationId)).toHaveLength(1);
    await runJobsUntilIdle(deps);

    expect(deps.fakes.slack.sent).toEqual([
      {
        webhookUrl: WEBHOOK,
        text: `${i.text}\n${deps.config.APP_URL}${i.href}`,
      },
    ]);
    const [d] = await slackDeliveries(on!.notificationId);
    expect(d!.status).toBe('sent');
  });

  it('creates no Slack delivery without a connection, even with the pref on', async () => {
    const { userId, cookie } = await signUpAndLogIn(app, deps);
    await enableSlack(cookie);
    const r = await doNotify(input(userId));
    expect(await slackDeliveries(r!.notificationId)).toHaveLength(0);
  });

  it('marks a delivery failed with slack_webhook_gone when Slack answers 404', async () => {
    const { userId, cookie } = await signUpAndLogIn(app, deps);
    await connect(cookie, WEBHOOK);
    await enableSlack(cookie);
    const r = await doNotify(input(userId));
    deps.fakes.slack.failWith = new Error('slack_http_404: no_service');
    await runJobsUntilIdle(deps);
    const [d] = await slackDeliveries(r!.notificationId);
    expect(d).toMatchObject({
      status: 'failed',
      lastError: 'slack_webhook_gone',
    });
  });

  it('DELETE removes the row; a pending delivery then fails with slack_not_connected', async () => {
    const { userId, cookie } = await signUpAndLogIn(app, deps);
    await connect(cookie, WEBHOOK);
    await enableSlack(cookie);
    const r = await doNotify(input(userId));
    expect(await slackDeliveries(r!.notificationId)).toHaveLength(1);

    const del = await app.inject({
      method: 'DELETE',
      url: '/api/v1/settings/slack',
      headers: { cookie },
    });
    expect(del.statusCode).toBe(204);
    expect(await rowOf(userId)).toHaveLength(0);

    deps.fakes.slack.clear();
    await runJobsUntilIdle(deps);
    const [d] = await slackDeliveries(r!.notificationId);
    expect(d).toMatchObject({
      status: 'failed',
      lastError: 'slack_not_connected',
    });
    expect(deps.fakes.slack.sent).toHaveLength(0);
  });
});
