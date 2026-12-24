import { pushSubscriptions } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { isRepoAccessLostNotice } from '../email-template.js';
import type { NotificationKind } from '../service.js';
import { PermanentDeliveryError, type ChannelSender } from './types.js';

/** The same labels as the Settings grid. */
export const PUSH_TITLES: Record<NotificationKind, string> = {
  input_needed: 'Input needed',
  reminder: 'Reminder',
  sign_in_needed: 'Sign-in needed',
  compute_80: "80% of today's hours used",
  pr_ready: 'PR ready',
  demo_skipped: 'No demo',
  github_needed: 'Reconnect GitHub',
  run_partial: 'Run partly done',
  run_failed: 'Run failed',
  daily_limit: 'Out of hours for today',
  low_balance: 'Less than 1 hour left',
  no_balance: 'Out of working hours',
  hours_added: 'Hours added',
};

/**
 * Sends to every device of the user. A device the push service reports gone is deleted.
 * A retry sends to all devices again; the `tag` (the notification id) makes the browser
 * replace the earlier one instead of showing it twice.
 */
export const pushChannel: ChannelSender = {
  async isAvailable(tx, userId) {
    const rows = await tx
      .select({ id: pushSubscriptions.id })
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.userId, userId))
      .limit(1);
    return rows.length > 0;
  },

  async send(deps, ctx) {
    const subs = await deps.db
      .select()
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.userId, ctx.user.id));
    if (subs.length === 0)
      throw new PermanentDeliveryError('no_push_subscriptions');

    const payload = {
      title:
        ctx.notification.kind === 'github_needed' && isRepoAccessLostNotice(ctx.notification.text)
          ? 'Restore repo access'
          : PUSH_TITLES[ctx.notification.kind],
      body: ctx.notification.text,
      url: ctx.absoluteUrl,
      tag: ctx.notification.id,
    };

    let sent = 0;
    let firstError: unknown;
    for (const sub of subs) {
      try {
        const result = await deps.push.send(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          payload,
        );
        if (result === 'gone') {
          await deps.db
            .delete(pushSubscriptions)
            .where(eq(pushSubscriptions.id, sub.id));
        } else {
          sent++;
          await deps.db
            .update(pushSubscriptions)
            .set({ lastUsedAt: deps.clock.now() })
            .where(eq(pushSubscriptions.id, sub.id));
        }
      } catch (err) {
        firstError ??= err;
      }
    }

    if (sent > 0) return;
    if (firstError !== undefined) throw firstError;
    throw new PermanentDeliveryError('push_subscriptions_gone');
  },
};
