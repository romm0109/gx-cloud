import {
  notificationDeliveries,
  notificationPrefs,
  notifications,
  withTx,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { deadlineRun, openQuestionRow } from '../../../test/deadlines.js';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  runJobsUntilIdle,
  signUpAndLogIn,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import type { EmailMessage } from '../../providers/email/types.js';
import { DEFAULT_CHANNELS } from './defaults.js';
import { renderNotificationEmail } from './email-template.js';
import { deliverNotification } from './jobs.js';
import { answerQuestions } from '../questions/service.js';
import {
  closeNotifications,
  listNotifications,
  notify,
  type NotifyInput,
} from './service.js';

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

beforeEach(() => deps.fakes.email.clear());

let keyCounter = 0;
const input = (
  userId: string,
  over: Partial<NotifyInput> = {},
): NotifyInput => ({
  userId,
  kind: 'pr_ready',
  dedupeKey: `pr_ready:${++keyCounter}`,
  text: 'PR ready for acme/api',
  href: '/runs/run_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b',
  ...over,
});

const doNotify = (i: NotifyInput) =>
  withTx(deps.db, (tx) => notify(tx, deps, i));

const deliveriesOf = (notificationId: string) =>
  deps.db
    .select()
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.notificationId, notificationId));

const jobCount = async (deliveryId?: string) => {
  const { rows } = await deps.pool.query<{ n: string }>(
    `select count(*) as n from graphile_worker.jobs where task_identifier = 'deliver_notification'
       and ($1::text is null or key = $1)`,
    [deliveryId ? `deliver_notification:${deliveryId}` : null],
  );
  return Number(rows[0]!.n);
};

const list = (cookie: string, qs = '') =>
  app.inject({
    method: 'GET',
    url: `/api/v1/notifications${qs}`,
    headers: { cookie },
  });

const putPref = (cookie: string, payload: object) =>
  app.inject({
    method: 'PUT',
    url: '/api/v1/settings/notifications',
    headers: { cookie },
    payload,
  });

describe('notify()', () => {
  it('creates one notification and one email delivery per dedupeKey', async () => {
    const { userId } = await signUpAndLogIn(app, deps);
    const i = input(userId, { dedupeKey: 'pr_ready:same' });
    const first = await doNotify(i);
    const second = await doNotify({ ...i, text: 'again' });
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    const rows = await deps.db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, userId));
    expect(rows).toHaveLength(1);
    const ds = await deliveriesOf(first!.notificationId);
    expect(ds.map((d) => [d.channel, d.status, d.attempts])).toEqual([
      ['email', 'pending', 0],
    ]);
    expect(await jobCount(ds[0]!.id)).toBe(1);
  });

  it('follows the defaults, and a pref turned off creates no delivery', async () => {
    const { userId, cookie } = await signUpAndLogIn(app, deps);
    const on = await doNotify(
      input(userId, { kind: 'input_needed', dedupeKey: 'input_needed:q1' }),
    );
    expect(
      (await deliveriesOf(on!.notificationId)).map((d) => d.channel),
    ).toEqual(['email']);

    const res = await putPref(cookie, {
      kind: 'input_needed',
      channel: 'email',
      enabled: false,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().prefs.input_needed).toEqual({
      email: false,
      dashboard: true,
      push: true,
      slack: false,
    });

    const off = await doNotify(
      input(userId, { kind: 'input_needed', dedupeKey: 'input_needed:q2' }),
    );
    expect(off).not.toBeNull();
    expect(await deliveriesOf(off!.notificationId)).toHaveLength(0);
  });

  it('with dashboard off, lists the notification but leaves it out of unreadCount', async () => {
    const { userId, cookie } = await signUpAndLogIn(app, deps);
    await putPref(cookie, {
      kind: 'run_failed',
      channel: 'dashboard',
      enabled: false,
    });
    const r = await doNotify(
      input(userId, {
        kind: 'run_failed',
        dedupeKey: 'run_failed:r1',
        text: 'Run failed',
      }),
    );
    const [row] = await deps.db
      .select()
      .from(notifications)
      .where(eq(notifications.id, r!.notificationId));
    expect(row!.inDashboard).toBe(false);

    const res = await list(cookie);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      id: toApiId('ntf', r!.notificationId),
      kind: 'run_failed',
      read: false,
      inDashboard: false,
      runId: null,
    });
    expect(body.unreadCount).toBe(0);
  });

  it('rolls back with the caller: no notification and no job', async () => {
    const { userId } = await signUpAndLogIn(app, deps);
    const before = await jobCount();
    await expect(
      withTx(deps.db, async (tx) => {
        await notify(tx, deps, input(userId, { dedupeKey: 'rollback:1' }));
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(
      await deps.db
        .select()
        .from(notifications)
        .where(eq(notifications.userId, userId)),
    ).toHaveLength(0);
    expect(await jobCount()).toBe(before);
  });
});

describe('deliver_notification', () => {
  it('sends exactly one email with the absolute link, and running again sends nothing', async () => {
    const { userId, email } = await signUpAndLogIn(app, deps);
    await runJobsUntilIdle(deps); // the signup's verification email
    deps.fakes.email.clear();
    const i = input(userId, { text: 'PR <ready> for acme/api' });
    const r = await doNotify(i);
    await runJobsUntilIdle(deps);
    const sent = deps.fakes.email.sent.filter((m) => m.to === email);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe('PR ready');
    expect(sent[0]!.text).toContain(`${deps.config.APP_URL}${i.href}`);
    expect(sent[0]!.text).toContain(
      `${deps.config.APP_URL}/settings#notifications`,
    );
    expect(sent[0]!.html).toContain('PR &lt;ready&gt; for acme/api');
    expect(sent[0]!.html).toContain('Open in gx Cloud');

    const [d] = await deliveriesOf(r!.notificationId);
    expect(d).toMatchObject({ status: 'sent', attempts: 0 });
    expect(d!.sentAt?.toISOString()).toBe(deps.clock.now().toISOString());

    await deliverNotification({ deliveryId: d!.id }, deps);
    await runJobsUntilIdle(deps);
    expect(deps.fakes.email.sent.filter((m) => m.to === email)).toHaveLength(1);
  });

  it('retries a failing sender, then marks the delivery failed after 5 attempts', async () => {
    const failing = await createTestDeps({
      email: {
        async send(_m: EmailMessage) {
          throw new Error('smtp down');
        },
      },
    });
    try {
      const fapp = await buildApp(failing);
      const { userId } = await signUpAndLogIn(fapp, failing);
      const r = await withTx(failing.db, (tx) =>
        notify(tx, failing, input(userId)),
      );
      const attemptsSeen: number[] = [];
      for (let i = 0; i < 6; i++) {
        await runJobsUntilIdle(failing);
        const [d] = await deliveriesOf2(failing, r!.notificationId);
        attemptsSeen.push(d!.attempts);
        if (d!.status === 'failed') break;
        // Skip Graphile Worker's backoff.
        await failing.pool.query(
          `update graphile_worker._private_jobs set run_at = now() where key = $1`,
          [`deliver_notification:${d!.id}`],
        );
      }
      expect(attemptsSeen).toEqual([1, 2, 3, 4, 5]);
      const [d] = await deliveriesOf2(failing, r!.notificationId);
      expect(d).toMatchObject({
        status: 'failed',
        attempts: 5,
        lastError: 'smtp down',
      });
      await fapp.close();
    } finally {
      await failing.close();
    }
  });
});

const deliveriesOf2 = (d: TestDeps, notificationId: string) =>
  d.db
    .select()
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.notificationId, notificationId));

describe('read state', () => {
  it('marks one and all read, and 404s for another user', async () => {
    const { userId, cookie } = await signUpAndLogIn(app, deps);
    const needs = { kind: 'input_needed' as const };
    const q = await doNotify(
      input(userId, { ...needs, dedupeKey: `input_needed:${++keyCounter}` }),
    );
    const a = await doNotify(
      input(userId, { kind: 'pr_ready', dedupeKey: `pr_ready:${++keyCounter}` }),
    );
    await doNotify(
      input(userId, { kind: 'pr_ready', dedupeKey: `pr_ready:${++keyCounter}` }),
    );
    expect((await list(cookie)).json().unreadCount).toBe(1);

    const id = toApiId('ntf', a!.notificationId);
    const one = await app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${id}/read`,
      headers: { cookie },
    });
    expect(one.statusCode).toBe(204);
    const after = (await list(cookie)).json();
    expect(after.items.find((n: { id: string }) => n.id === id).read).toBe(
      true,
    );

    // Opening a needs-you item marks it read too, and the badge drops.
    const qid = toApiId('ntf', q!.notificationId);
    const openQ = await app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${qid}/read`,
      headers: { cookie },
    });
    expect(openQ.statusCode).toBe(204);
    const afterQ = (await list(cookie)).json();
    expect(afterQ.unreadCount).toBe(0);
    expect(afterQ.items.find((n: { id: string }) => n.id === qid).read).toBe(
      true,
    );

    const other = await signUpAndLogIn(app, deps);
    const denied = await app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${id}/read`,
      headers: { cookie: other.cookie },
    });
    expect(denied.statusCode).toBe(404);
    expect(denied.json().error.code).toBe('notification_not_found');
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/notifications/nope/read',
      headers: { cookie },
    });
    expect(bad.statusCode).toBe(404);

    // Mark all read leaves needs-you items open.
    const q2 = await doNotify(
      input(userId, { ...needs, dedupeKey: `input_needed:${++keyCounter}` }),
    );
    const all = await app.inject({
      method: 'POST',
      url: '/api/v1/notifications/read-all',
      headers: { cookie },
    });
    expect(all.statusCode).toBe(204);
    const afterAll = (await list(cookie)).json();
    expect(afterAll.unreadCount).toBe(1);
    expect(
      afterAll.items.find(
        (n: { id: string }) => n.id === toApiId('ntf', q2!.notificationId),
      ).read,
    ).toBe(false);
    expect(
      afterAll.items.map((n: { kind: string; read: boolean }) => [
        n.kind,
        n.read,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ['input_needed', false],
        ['input_needed', true],
        ['pr_ready', true],
        ['pr_ready', true],
      ]),
    );
  });

  it('pages newest first with nextBefore', async () => {
    const { userId, cookie } = await signUpAndLogIn(app, deps);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++)
      ids.push(
        toApiId(
          'ntf',
          (await doNotify(input(userId, { text: `n${i}` })))!.notificationId,
        ),
      );
    const p1 = (await list(cookie, '?limit=2')).json();
    expect(p1.items.map((n: { text: string }) => n.text)).toEqual(['n2', 'n1']);
    expect(p1.nextBefore).toBe(ids[1]);
    const p2 = (await list(cookie, `?limit=2&before=${p1.nextBefore}`)).json();
    expect(p2.items.map((n: { text: string }) => n.text)).toEqual(['n0']);
    expect(p2.nextBefore).toBeNull();
    expect((await list(cookie, '?limit=0')).statusCode).toBe(400);
  });

  it('answers 401 not_logged_in without a session', async () => {
    for (const [method, url] of [
      ['GET', '/api/v1/notifications'],
      ['POST', '/api/v1/notifications/read-all'],
      [
        'POST',
        `/api/v1/notifications/${toApiId('ntf', '0190a3b2-7c4d-7e8f-9a0b-1c2d3e4f5a6b')}/read`,
      ],
      ['GET', '/api/v1/settings/notifications'],
      ['PUT', '/api/v1/settings/notifications'],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        payload: method === 'PUT' ? {} : undefined,
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('not_logged_in');
    }
  });
});

describe('Needs you', () => {
  it('the badge counts only unread needs-you kinds, and filter=needs lists only them', async () => {
    const { userId, cookie } = await signUpAndLogIn(app, deps);
    await doNotify(input(userId)); // pr_ready
    await doNotify(
      input(userId, {
        kind: 'run_failed',
        dedupeKey: `run_failed:${++keyCounter}`,
      }),
    );
    const sign = await doNotify(
      input(userId, {
        kind: 'sign_in_needed',
        dedupeKey: `sign_in_needed:${++keyCounter}`,
      }),
    );
    await doNotify(
      input(userId, {
        kind: 'github_needed',
        dedupeKey: `github_needed:${++keyCounter}`,
      }),
    );
    const all = (await list(cookie)).json();
    expect(all.items).toHaveLength(4);
    expect(all.unreadCount).toBe(2);

    // Opening it marks it read and closes it.
    await app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${toApiId('ntf', sign!.notificationId)}/read`,
      headers: { cookie },
    });
    expect((await list(cookie)).json().unreadCount).toBe(1);
    const needs = (await list(cookie, '?filter=needs')).json();
    expect(needs.items.map((n: { kind: string }) => n.kind)).toEqual([
      'github_needed',
    ]);
    expect(needs.unreadCount).toBe(1);
    expect((await list(cookie, '?filter=nope')).statusCode).toBe(400);
  });

  it('answering a question closes its input_needed and reminder, and the badge drops by one', async () => {
    const { run, user } = await deadlineRun(deps, 'planning');
    const q = await openQuestionRow(deps, run.id);
    const other = await openQuestionRow(deps, run.id);
    const ask = (questionId: string, kind: 'input_needed' | 'reminder') =>
      doNotify(
        input(user.id, {
          kind,
          dedupeKey: `${kind}:${questionId}`,
          runId: run.id,
          questionId,
        }),
      );
    await ask(q.id, 'input_needed');
    await ask(q.id, 'reminder');
    await ask(other.id, 'input_needed');
    await doNotify(input(user.id, { runId: run.id })); // pr_ready: not counted
    const badge = async () =>
      (await listNotifications(deps.db, user.id, {})).unreadCount;
    expect(await badge()).toBe(3);

    await answerQuestions(
      deps,
      user.id,
      [{ questionId: q.id, optionId: 'redis' }],
      'web',
    );

    const open = await listNotifications(deps.db, user.id, { filter: 'needs' });
    expect(open.items).toHaveLength(1);
    expect(open.items[0]!.kind).toBe('input_needed');
    expect(open.unreadCount).toBe(2 - 1);
    const rows = await deps.db
      .select()
      .from(notifications)
      .where(eq(notifications.questionId, q.id));
    expect(rows.map((r) => r.readAt?.toISOString())).toEqual([
      deps.clock.now().toISOString(),
      deps.clock.now().toISOString(),
    ]);
  });

  it('closeNotifications closes the run’s or the user’s items of the given kinds only', async () => {
    const a = await deadlineRun(deps, 'signing_in');
    const b = await deadlineRun(deps, 'signing_in');
    const user = a.user.id;
    // Two runs of different users; one user gets two sign-in items and a GitHub one.
    const mine = await doNotify(
      input(user, {
        kind: 'sign_in_needed',
        dedupeKey: `sign_in_needed:${a.run.id}`,
        runId: a.run.id,
      }),
    );
    await doNotify(
      input(b.user.id, {
        kind: 'sign_in_needed',
        dedupeKey: `sign_in_needed:${b.run.id}`,
        runId: b.run.id,
      }),
    );
    await doNotify(
      input(user, { kind: 'github_needed', dedupeKey: 'github_needed:x' }),
    );
    await withTx(deps.db, (tx) =>
      closeNotifications(tx, {
        userId: user,
        kinds: ['sign_in_needed'],
        runId: a.run.id,
        now: deps.clock.now(),
      }),
    );
    const open = await listNotifications(deps.db, user, { filter: 'needs' });
    expect(open.items.map((n) => n.kind)).toEqual(['github_needed']);
    expect(
      open.items.some((n) => n.id === toApiId('ntf', mine!.notificationId)),
    ).toBe(false);
    expect((await listNotifications(deps.db, b.user.id, {})).unreadCount).toBe(
      1,
    );
  });
});

describe('preferences', () => {
  it('returns the defaults and stores only differences', async () => {
    const { userId, cookie } = await signUpAndLogIn(app, deps);
    const get = await app.inject({
      method: 'GET',
      url: '/api/v1/settings/notifications',
      headers: { cookie },
    });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toEqual({ prefs: DEFAULT_CHANNELS });

    const rowsFor = () =>
      deps.db
        .select()
        .from(notificationPrefs)
        .where(
          and(
            eq(notificationPrefs.userId, userId),
            eq(notificationPrefs.kind, 'pr_ready'),
          ),
        );
    await putPref(cookie, {
      kind: 'pr_ready',
      channel: 'slack',
      enabled: true,
    });
    expect(await rowsFor()).toHaveLength(1);
    const back = await putPref(cookie, {
      kind: 'pr_ready',
      channel: 'slack',
      enabled: false,
    });
    expect(back.json()).toEqual({ prefs: DEFAULT_CHANNELS });
    expect(await rowsFor()).toHaveLength(0);

    const bad = await putPref(cookie, {
      kind: 'nope',
      channel: 'email',
      enabled: true,
    });
    expect(bad.statusCode).toBe(400);
  });
});

describe('renderNotificationEmail', () => {
  it('uses the subject for each kind', () => {
    const r = (kind: NotifyInput['kind']) =>
      renderNotificationEmail({
        kind,
        text: 'Which DB?',
        absoluteUrl: 'http://app.test/runs/x',
      }).subject;
    expect(r('input_needed')).toBe('Input needed: Which DB?');
    expect(r('reminder')).toBe('Reminder: Which DB?');
    expect(r('daily_limit')).toBe('Out of hours for today');
    expect(r('compute_80')).toBe("80% of today's hours used");
    expect(r('sign_in_needed')).toBe('Sign in to continue your run');
    expect(r('github_needed')).toBe('Reconnect GitHub to get your pull requests');
  });

  it('a lost repo’s github_needed isn’t titled "Reconnect GitHub" (R4.5)', () => {
    expect(
      renderNotificationEmail({
        kind: 'github_needed',
        text: 'We lost access to acme/api. Restore access within 7 days to get your PRs.',
        absoluteUrl: 'http://app.test/runs/x',
      }).subject,
    ).toBe('Restore access to your repo to get your pull requests');
  });
});
