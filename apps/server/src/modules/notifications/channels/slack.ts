import { slackConnections } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { PermanentDeliveryError, type ChannelSender } from './types.js';

/** Slack through the user's incoming webhook. Plain text and a link, no buttons (PRD 7.15). */
export const slackChannel: ChannelSender = {
  async isAvailable(tx, userId) {
    const [row] = await tx
      .select({ userId: slackConnections.userId })
      .from(slackConnections)
      .where(eq(slackConnections.userId, userId))
      .limit(1);
    return !!row;
  },
  async send(deps, ctx) {
    const [row] = await deps.db
      .select()
      .from(slackConnections)
      .where(eq(slackConnections.userId, ctx.user.id))
      .limit(1);
    if (!row) throw new PermanentDeliveryError('slack_not_connected');
    const webhookUrl = deps.crypto.decrypt(
      row.ciphertext,
      row.encryptionKeyVersion,
    );
    try {
      await deps.slack.send(
        webhookUrl,
        `${ctx.notification.text}\n${ctx.absoluteUrl}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      if (
        message.startsWith('slack_http_404') ||
        message.startsWith('slack_http_410')
      ) {
        throw new PermanentDeliveryError('slack_webhook_gone');
      }
      throw err;
    }
  },
};
