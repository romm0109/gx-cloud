import {
  notificationDeliveries,
  pushSubscriptions,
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

let counter = 0;
const endpoint = () => `https://fcm.googleapis.com/fcm/send/test-${++counter}`;
const sub = (ep: string, label = 'Chrome on macOS') => ({
  endpoint: ep,
  keys: { p256dh: `p256dh-${ep}`, auth: `auth-${ep}` },
  label,
});

const save = (cookie: string, payload: object) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/push/subscriptions',
    headers: { cookie },
    payload,
  });
const listSubs = (cookie: string) =>
  app.inject({
    method: 'GET',
    url: '/api/v1/push/subscriptions',
    headers: { cookie },
  });

const input = (
  userId: string,
  over: Partial<NotifyInput> = {},
): NotifyInput => ({
  userId,
  kind: 'input_needed',
  dedupeKey: `input_needed:${++counter}`,
  text: 'Which database should the API use?',
  href: '/runs/run_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b/questions/q_0190a3b27c4d7e8f9a0b1c2d3e4f5a6c',
  ...over,
});
const doNotify = (i: NotifyInput) =>
  withTx(deps.db, (tx) => notify(tx, deps, i));
const pushDeliveriesOf = async (notificationId: string) =>
  (
    await deps.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.notificationId, notificationId))
  ).filter((d) => d.channel === 'push');
const subsOf = (userId: string) =>
  deps.db
    .select()
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, userId));

describe('push routes', () => {
  it('returns the VAPID public key', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/push/public-key',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ publicKey: deps.config.VAPID_PUBLIC_KEY });
  });

  it('answers 503 push_not_configured without VAPID keys', async () => {
    const a = await buildApp({
      ...deps,
      config: { ...deps.config, VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '' },
    });
    try {
      const { cookie } = await signUpAndLogIn(app, deps);
      const res = await a.inject({
        method: 'GET',
        url: '/api/v1/push/public-key',
        headers: { cookie },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('push_not_configured');
    } finally {
      await a.close();
    }
  });

  it('saving the same endpoint twice keeps one row', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const ep = endpoint();
    const first = await save(cookie, sub(ep));
    expect(first.statusCode).toBe(201);
    const second = await save(cookie, {
      ...sub(ep, 'Chrome on Windows'),
      keys: { p256dh: 'new', auth: 'new' },
    });
    expect(second.statusCode).toBe(201);
    expect(second.json().id).toBe(first.json().id);
    const rows = await subsOf(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      p256dh: 'new',
      auth: 'new',
      label: 'Chrome on Windows',
    });
  });

  it('moves an endpoint to the account that saves it last', async () => {
    const a = await signUpAndLogIn(app, deps);
    const b = await signUpAndLogIn(app, deps);
    const ep = endpoint();
    await save(a.cookie, sub(ep));
    await save(b.cookie, sub(ep));
    expect(await subsOf(a.userId)).toHaveLength(0);
    expect(await subsOf(b.userId)).toHaveLength(1);
  });

  it('rejects an incomplete subscription', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await save(cookie, {
      endpoint: endpoint(),
      keys: { p256dh: 'x' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_push_subscription');
    const http = await save(cookie, sub('http://fcm.googleapis.com/fcm/send/x'));
    expect(http.statusCode).toBe(400);
  });

  it('refuses endpoints that are not a browser push service', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    for (const ep of [
      'https://169.254.169.254/latest/meta-data/',
      'https://localhost:3000/api/v1/me',
      'https://127.0.0.1/x',
      'https://fcm.googleapis.com.evil.test/x',
      'https://evilfcm.googleapis.com.attacker.test/x',
      'https://fcm.googleapis.com:8443/x',
      'https://user:pw@fcm.googleapis.com/x',
    ]) {
      const res = await save(cookie, sub(ep));
      expect(res.statusCode, ep).toBe(400);
    }
    for (const ep of [
      'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://web.push.apple.com/QOk-abc',
      'https://wns2-par02p.notify.windows.com/w/?token=abc',
    ]) {
      const res = await save(cookie, sub(ep));
      expect(res.statusCode, ep).toBeLessThan(300);
    }
    expect(await subsOf(userId)).toHaveLength(3);
  });

  it('lists devices without endpoints or keys, and DELETE removes only the caller’s row', async () => {
    const a = await signUpAndLogIn(app, deps);
    const b = await signUpAndLogIn(app, deps);
    const ep = endpoint();
    await save(a.cookie, sub(ep));
    const res = await listSubs(a.cookie);
    expect(res.statusCode).toBe(200);
    const items = res.json().items;
    expect(items).toHaveLength(1);
    expect(Object.keys(items[0]).sort()).toEqual([
      'createdAt',
      'id',
      'label',
      'lastUsedAt',
    ]);
    expect(items[0].id).toMatch(/^psub_[0-9a-f]{32}$/);
    expect(res.body).not.toContain('p256dh');
    expect(res.body).not.toContain(ep);

    const other = await app.inject({
      method: 'DELETE',
      url: '/api/v1/push/subscriptions',
      headers: { cookie: b.cookie },
      payload: { endpoint: ep },
    });
    expect(other.statusCode).toBe(204);
    expect(await subsOf(a.userId)).toHaveLength(1);

    const del = await app.inject({
      method: 'DELETE',
      url: '/api/v1/push/subscriptions',
      headers: { cookie: a.cookie },
      payload: { endpoint: ep },
    });
    expect(del.statusCode).toBe(204);
    expect(await subsOf(a.userId)).toHaveLength(0);
  });
});

describe('push channel', () => {
  it('sends title, text, absolute url and tag to every device', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const [ep1, ep2] = [endpoint(), endpoint()];
    await save(cookie, sub(ep1));
    await save(cookie, sub(ep2));
    const i = input(userId);
    const r = await doNotify(i);
    const [d] = await pushDeliveriesOf(r!.notificationId);
    expect(d).toMatchObject({ status: 'pending' });

    await runJobsUntilIdle(deps);
    const sent = deps.fakes.push.sent.filter(
      (s) => s.subscription.endpoint === ep1 || s.subscription.endpoint === ep2,
    );
    expect(sent).toHaveLength(2);
    expect(sent[0]!.payload).toEqual({
      title: 'Input needed',
      body: i.text,
      url: `${deps.config.APP_URL}${i.href}`,
      tag: r!.notificationId,
    });
    expect(sent[0]!.subscription.keys).toEqual({
      p256dh: `p256dh-${ep1}`,
      auth: `auth-${ep1}`,
    });
    const [after] = await pushDeliveriesOf(r!.notificationId);
    expect(after).toMatchObject({ status: 'sent' });
  });

  it('creates no push delivery without a subscription', async () => {
    const { userId } = await signUpAndLogIn(app, deps);
    const r = await doNotify(input(userId));
    expect(await pushDeliveriesOf(r!.notificationId)).toHaveLength(0);
  });

  it('creates no push delivery for compute_80 (push off by default)', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await save(cookie, sub(endpoint()));
    const r = await doNotify(
      input(userId, {
        kind: 'compute_80',
        dedupeKey: `compute_80:${++counter}`,
      }),
    );
    expect(await pushDeliveriesOf(r!.notificationId)).toHaveLength(0);
  });

  it('deletes a gone subscription and fails the delivery without retrying', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const ep = endpoint();
    await save(cookie, sub(ep));
    deps.fakes.push.goneEndpoints.add(ep);
    const r = await doNotify(input(userId));
    await runJobsUntilIdle(deps);
    expect(await subsOf(userId)).toHaveLength(0);
    const [d] = await pushDeliveriesOf(r!.notificationId);
    expect(d).toMatchObject({
      status: 'failed',
      attempts: 0,
      lastError: 'push_subscriptions_gone',
    });
  });

  it('keeps the delivery sent when one of two devices is gone', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const [gone, live] = [endpoint(), endpoint()];
    await save(cookie, sub(gone));
    await save(cookie, sub(live));
    deps.fakes.push.goneEndpoints.add(gone);
    const r = await doNotify(input(userId));
    await runJobsUntilIdle(deps);
    expect((await subsOf(userId)).map((s) => s.endpoint)).toEqual([live]);
    const [d] = await pushDeliveriesOf(r!.notificationId);
    expect(d).toMatchObject({ status: 'sent' });
  });
});
