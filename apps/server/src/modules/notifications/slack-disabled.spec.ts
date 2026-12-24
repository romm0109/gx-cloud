import { notificationDeliveries, notifications, slackConnections, withTx } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createTestDeps, runJobsUntilIdle, signUpAndLogIn, type TestDeps } from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { notify } from './service.js';

/** SLACK_ENABLED=false, the default (PRD 7.6): no Slack routes, no Slack sends. */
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

const WEBHOOK = 'https://hooks.slack.com/services/T000/B000/XXXXabc123';

/** Stores a connection directly: the PUT route is off. */
async function storeConnection(userId: string) {
  const { ciphertext, keyVersion } = deps.crypto.encrypt(WEBHOOK);
  const now = deps.clock.now();
  await deps.db.insert(slackConnections).values({
    userId,
    ciphertext,
    encryptionKeyVersion: keyVersion,
    channelName: null,
    createdAt: now,
    updatedAt: now,
  });
}

describe('SLACK_ENABLED=false', () => {
  it('is the default', () => {
    expect(deps.config.SLACK_ENABLED).toBe(false);
  });

  it('answers 404 slack_disabled on every Slack route, sending nothing', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    for (const method of ['GET', 'PUT', 'DELETE'] as const) {
      const res = await app.inject({
        method,
        url: '/api/v1/settings/slack',
        headers: { cookie },
        ...(method === 'PUT' ? { payload: { webhookUrl: WEBHOOK } } : {}),
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('slack_disabled');
    }
    expect(deps.fakes.slack.sent).toHaveLength(0);
  });

  it('reports features.slack: false in GET /api/v1/settings', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await app.inject({ method: 'GET', url: '/api/v1/settings', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json().features).toEqual({ slack: false, codex: false });
  });

  it('queues no Slack delivery and sends nothing, even when connected with the pref on', async () => {
    const { userId, cookie } = await signUpAndLogIn(app, deps);
    await storeConnection(userId);
    const pref = await app.inject({
      method: 'PUT',
      url: '/api/v1/settings/notifications',
      headers: { cookie },
      payload: { kind: 'pr_ready', channel: 'slack', enabled: true },
    });
    expect(pref.statusCode).toBe(200);

    const r = await withTx(deps.db, (tx) =>
      notify(tx, deps, {
        userId,
        kind: 'pr_ready',
        dedupeKey: 'pr_ready:slack-off:1',
        text: 'PR ready for acme/api',
        href: '/runs/run_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b',
      }),
    );
    const ds = await deps.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.notificationId, r!.notificationId));
    expect(ds.filter((d) => d.channel === 'slack')).toHaveLength(0);
    await runJobsUntilIdle(deps);
    expect(deps.fakes.slack.sent).toHaveLength(0);
  });

  it('fails a Slack delivery queued before the flag went off with slack_disabled, sending nothing', async () => {
    const { userId } = await signUpAndLogIn(app, deps);
    await storeConnection(userId);
    const [n] = await deps.db
      .insert(notifications)
      .values({ userId, kind: 'pr_ready', dedupeKey: 'pr_ready:slack-off:queued', text: 'PR ready', href: '/runs', inDashboard: true })
      .returning({ id: notifications.id });
    const [d] = await deps.db
      .insert(notificationDeliveries)
      .values({ notificationId: n!.id, channel: 'slack', status: 'pending', attempts: 0 })
      .returning({ id: notificationDeliveries.id });
    await withTx(deps.db, (tx) =>
      deps.jobs.add(tx, 'deliver_notification', { deliveryId: d!.id }, { jobKey: `deliver_notification:${d!.id}` }),
    );
    await runJobsUntilIdle(deps);

    const [after] = await deps.db.select().from(notificationDeliveries).where(eq(notificationDeliveries.id, d!.id));
    expect(after).toMatchObject({ status: 'failed', lastError: 'slack_disabled' });
    expect(deps.fakes.slack.sent).toHaveLength(0);
  });
});
