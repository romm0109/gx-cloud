import {
  gitHostText,
  NEEDS_YOU_KINDS,
  type ListNotificationsResponse,
  type NotificationDto,
  type NotificationPrefsDto,
  type SetNotificationPrefBody,
} from '@graph-execution-cloud/contracts';
import {
  DELIVERY_CHANNELS,
  notificationDeliveries,
  notificationPrefs,
  notifications,
  type Db,
  type NotificationChannel as DbNotificationChannel,
  type NotificationKind as DbNotificationKind,
  type Tx,
} from '@graph-execution-cloud/db';
import {
  fromApiId,
  InvalidIdError,
  toApiId,
} from '@graph-execution-cloud/shared';
import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNull,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { channelSenders } from './channels/index.js';
import { isDefault, resolvePrefs } from './defaults.js';

export type NotificationKind = DbNotificationKind;
export type NotificationChannel = DbNotificationChannel;

export interface NotifyInput {
  userId: string; // users.id (uuid)
  kind: NotificationKind;
  /** Unique per user, e.g. `input_needed:${questionId}`, `reminder:${questionId}:1`, `compute_80:${runId}`. */
  dedupeKey: string;
  /** One line, shown in the dashboard and used as the email/push/Slack body. */
  text: string;
  /** App-relative link, e.g. `/runs/run_…/questions/q_…`. */
  href: string;
  runId?: string; // runs.id (uuid)
  questionId?: string; // questions.id (uuid)
}

export const DELIVER_MAX_ATTEMPTS = 5;

export { NEEDS_YOU_KINDS };

/** Open needs-you items: unread notifications of a needs-you kind. */
const openNeedsYou = (userId: string) =>
  and(
    eq(notifications.userId, userId),
    isNull(notifications.readAt),
    inArray(notifications.kind, [...NEEDS_YOU_KINDS]),
  );

/**
 * Closes (marks read) the user's unread notifications of `kinds` once their action is done:
 * the ones of `questionIds` and/or of `runId` when given, else all of the user's.
 */
export async function closeNotifications(
  tx: Db | Tx,
  input: {
    userId: string;
    kinds: readonly NotificationKind[];
    questionIds?: string[];
    runId?: string;
    /** Left open: the notifications of these runs. */
    exceptRunIds?: string[];
    now: Date;
  },
): Promise<void> {
  if (input.kinds.length === 0) return;
  if (input.questionIds && input.questionIds.length === 0) return;
  const conditions = [
    eq(notifications.userId, input.userId),
    isNull(notifications.readAt),
    inArray(notifications.kind, [...input.kinds]),
  ];
  if (input.questionIds)
    conditions.push(inArray(notifications.questionId, input.questionIds));
  if (input.runId) conditions.push(eq(notifications.runId, input.runId));
  if (input.exceptRunIds && input.exceptRunIds.length > 0)
    conditions.push(
      or(
        isNull(notifications.runId),
        notInArray(notifications.runId, input.exceptRunIds),
      )!,
    );
  await tx
    .update(notifications)
    .set({ readAt: input.now })
    .where(and(...conditions));
}

/**
 * Closes a question's notifications and frees their dedupe keys, so a question that opens again
 * (a resumed run) sends its `input_needed` and reminders again. The rows stay as history.
 */
export async function retireNotifications(
  tx: Tx,
  questionId: string,
  now: Date,
): Promise<void> {
  await tx
    .update(notifications)
    .set({
      readAt: sql`coalesce(${notifications.readAt}, ${now.toISOString()}::timestamptz)`,
      dedupeKey: sql`${notifications.dedupeKey} || ':' || ${notifications.id}`,
    })
    .where(eq(notifications.questionId, questionId));
}

/** Records the notification and queues its deliveries in the caller's transaction.
 *  Returns null when a notification with the same dedupeKey already exists for the user. */
export async function notify(
  tx: Tx,
  deps: Pick<Deps, 'jobs' | 'config'>,
  input: NotifyInput,
): Promise<{ notificationId: string } | null> {
  const prefs = (await resolvePrefs(tx, input.userId))[input.kind];
  const [row] = await tx
    .insert(notifications)
    .values({
      userId: input.userId,
      kind: input.kind,
      dedupeKey: input.dedupeKey,
      text: gitHostText(input.text),
      href: input.href,
      runId: input.runId ?? null,
      questionId: input.questionId ?? null,
      inDashboard: prefs.dashboard,
    })
    .onConflictDoNothing({
      target: [notifications.userId, notifications.dedupeKey],
    })
    .returning({ id: notifications.id });
  if (!row) return null;

  for (const channel of DELIVERY_CHANNELS) {
    if (!prefs[channel]) continue;
    if (channel === 'slack' && !deps.config.SLACK_ENABLED) continue;
    const sender = channelSenders[channel];
    if (!sender || !(await sender.isAvailable(tx, input.userId))) continue;
    const [delivery] = await tx
      .insert(notificationDeliveries)
      .values({
        notificationId: row.id,
        channel,
        status: 'pending',
        attempts: 0,
      })
      .onConflictDoNothing({
        target: [
          notificationDeliveries.notificationId,
          notificationDeliveries.channel,
        ],
      })
      .returning({ id: notificationDeliveries.id });
    if (!delivery) continue;
    await deps.jobs.add(
      tx,
      'deliver_notification',
      { deliveryId: delivery.id },
      {
        jobKey: `deliver_notification:${delivery.id}`,
        maxAttempts: DELIVER_MAX_ATTEMPTS,
      },
    );
  }
  return { notificationId: row.id };
}

const notFound = () =>
  new AppError(
    404,
    'notification_not_found',
    'This notification no longer exists.',
  );

function parseNotificationId(id: string): string {
  try {
    return fromApiId('ntf', id);
  } catch (err) {
    if (err instanceof InvalidIdError) throw notFound();
    throw err;
  }
}

function toDto(r: typeof notifications.$inferSelect): NotificationDto {
  return {
    id: toApiId('ntf', r.id),
    kind: r.kind,
    text: r.text,
    href: r.href,
    runId: r.runId ? toApiId('run', r.runId) : null,
    createdAt: r.createdAt.toISOString(),
    read: r.readAt !== null,
    inDashboard: r.inDashboard,
  };
}

/**
 * Newest first, including the ones hidden from the dashboard. `filter: 'needs'` returns only
 * the open needs-you items. `unreadCount` (the badge) counts the open needs-you items shown in
 * the dashboard.
 */
export async function listNotifications(
  db: Db | Tx,
  userId: string,
  {
    limit = 50,
    before,
    filter = 'all',
  }: { limit?: number; before?: string; filter?: 'all' | 'needs' },
): Promise<ListNotificationsResponse> {
  const conditions = [
    filter === 'needs'
      ? openNeedsYou(userId)!
      : eq(notifications.userId, userId),
  ];
  if (before) {
    const beforeId = parseNotificationId(before);
    const [cursor] = await db
      .select({ id: notifications.id, createdAt: notifications.createdAt })
      .from(notifications)
      .where(
        and(eq(notifications.id, beforeId), eq(notifications.userId, userId)),
      )
      .limit(1);
    if (!cursor) throw notFound();
    conditions.push(
      sql`(${notifications.createdAt}, ${notifications.id}) < (${cursor.createdAt.toISOString()}::timestamptz, ${cursor.id}::uuid)`,
    );
  }
  const rows = await db
    .select()
    .from(notifications)
    .where(and(...conditions))
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const [unread] = await db
    .select({ n: count() })
    .from(notifications)
    .where(and(openNeedsYou(userId), eq(notifications.inDashboard, true)));
  const items = page.map(toDto);
  return {
    items,
    unreadCount: Number(unread?.n ?? 0),
    nextBefore:
      rows.length > limit && items.length > 0
        ? items[items.length - 1]!.id
        : null,
  };
}

export async function markRead(
  db: Db | Tx,
  userId: string,
  notificationId: string,
  now: Date,
): Promise<void> {
  const id = parseNotificationId(notificationId);
  const [row] = await db
    .select({ id: notifications.id, readAt: notifications.readAt })
    .from(notifications)
    .where(and(eq(notifications.id, id), eq(notifications.userId, userId)))
    .limit(1);
  if (!row) throw notFound();
  // Any kind, needs-you included: opening an item marks it read. (Mark all read still leaves
  // needs-you items open.)
  if (row.readAt) return;
  await db
    .update(notifications)
    .set({ readAt: now })
    .where(eq(notifications.id, id));
}

export async function markAllRead(
  db: Db | Tx,
  userId: string,
  now: Date,
): Promise<void> {
  await db
    .update(notifications)
    .set({ readAt: now })
    .where(
      and(
        eq(notifications.userId, userId),
        isNull(notifications.readAt),
        notInArray(notifications.kind, [...NEEDS_YOU_KINDS]),
      ),
    );
}

export async function getPrefs(
  db: Db | Tx,
  userId: string,
): Promise<NotificationPrefsDto> {
  return { prefs: await resolvePrefs(db, userId) };
}

/** Stores only differences from the defaults: setting a pref back to its default deletes the row. */
export async function setPref(
  db: Db | Tx,
  userId: string,
  { kind, channel, enabled }: SetNotificationPrefBody,
): Promise<NotificationPrefsDto> {
  if (isDefault(kind, channel, enabled)) {
    await db
      .delete(notificationPrefs)
      .where(
        and(
          eq(notificationPrefs.userId, userId),
          eq(notificationPrefs.kind, kind),
          eq(notificationPrefs.channel, channel),
        ),
      );
  } else {
    await db
      .insert(notificationPrefs)
      .values({ userId, kind, channel, enabled })
      .onConflictDoUpdate({
        target: [
          notificationPrefs.userId,
          notificationPrefs.kind,
          notificationPrefs.channel,
        ],
        set: { enabled },
      });
  }
  return getPrefs(db, userId);
}
