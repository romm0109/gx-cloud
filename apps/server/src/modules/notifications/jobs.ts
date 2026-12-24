import {
  notificationDeliveries,
  notifications,
  users,
} from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { JobHandler } from '../../worker/jobs.js';
import { channelSenders, PermanentDeliveryError } from './channels/index.js';
import { DELIVER_MAX_ATTEMPTS } from './service.js';

export interface DeliverNotificationPayload {
  deliveryId: string;
}

/** Sends one delivery once. Safe to run twice: a `sent` or `failed` delivery is left alone. */
export const deliverNotification: JobHandler<
  DeliverNotificationPayload
> = async ({ deliveryId }, deps) => {
  const [row] = await deps.db
    .select({
      delivery: notificationDeliveries,
      notification: notifications,
      user: { id: users.id, email: users.email },
    })
    .from(notificationDeliveries)
    .innerJoin(
      notifications,
      eq(notifications.id, notificationDeliveries.notificationId),
    )
    .innerJoin(users, eq(users.id, notifications.userId))
    .where(eq(notificationDeliveries.id, deliveryId))
    .limit(1);
  if (!row) return; // deleted with the user or the notification
  const { delivery, notification, user } = row;
  if (delivery.status === 'sent' || delivery.status === 'failed') return;

  const setDelivery = (
    patch: Partial<typeof notificationDeliveries.$inferInsert>,
  ) =>
    deps.db
      .update(notificationDeliveries)
      .set(patch)
      .where(eq(notificationDeliveries.id, delivery.id));

  // A Slack delivery queued before SLACK_ENABLED was turned off never sends.
  if (delivery.channel === 'slack' && !deps.config.SLACK_ENABLED) {
    await setDelivery({ status: 'failed', lastError: 'slack_disabled' });
    return;
  }

  const sender = channelSenders[delivery.channel];
  if (!sender) {
    await setDelivery({ status: 'failed', lastError: 'channel_not_available' });
    return;
  }

  try {
    await sender.send(deps, {
      delivery: {
        id: delivery.id,
        channel: delivery.channel,
        attempts: delivery.attempts,
      },
      notification: {
        id: notification.id,
        kind: notification.kind,
        text: notification.text,
        href: notification.href,
        runId: notification.runId,
      },
      user,
      absoluteUrl: `${deps.config.APP_URL}${notification.href}`,
    });
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(
      0,
      500,
    );
    if (err instanceof PermanentDeliveryError) {
      await setDelivery({ status: 'failed', lastError: message });
      return;
    }
    const attempts = delivery.attempts + 1;
    if (attempts >= DELIVER_MAX_ATTEMPTS) {
      await setDelivery({ status: 'failed', attempts, lastError: message });
      deps.logger.error(
        {
          deliveryId: delivery.id,
          channel: delivery.channel,
          runId: notification.runId,
        },
        'notification delivery failed for good',
      );
      return;
    }
    await setDelivery({ attempts, lastError: message });
    throw err;
  }
  await setDelivery({ status: 'sent', sentAt: deps.clock.now() });
};
