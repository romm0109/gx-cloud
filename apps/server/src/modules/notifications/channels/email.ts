import { renderNotificationEmail } from '../email-template.js';
import type { ChannelSender } from './types.js';

export const emailChannel: ChannelSender = {
  async isAvailable() {
    return true;
  },
  async send(deps, ctx) {
    await deps.email.send({
      to: ctx.user.email,
      ...renderNotificationEmail({
        kind: ctx.notification.kind,
        text: ctx.notification.text,
        absoluteUrl: ctx.absoluteUrl,
        appUrl: deps.config.APP_URL,
      }),
    });
  },
};
