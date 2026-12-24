import type { DeliveryChannel, Tx } from '@graph-execution-cloud/db';
import type { Deps } from '../../../deps.js';
import type { NotificationKind } from '../service.js';

export interface DeliveryContext {
  delivery: { id: string; channel: DeliveryChannel; attempts: number };
  notification: {
    id: string;
    kind: NotificationKind;
    text: string;
    href: string;
    runId: string | null;
  };
  user: { id: string; email: string };
  /** `${deps.config.APP_URL}${notification.href}` */
  absoluteUrl: string;
}

export interface ChannelSender {
  /** Whether this channel can reach the user at all (e.g. Slack is connected). Checked in notify(). */
  isAvailable(tx: Tx, userId: string): Promise<boolean>;
  /** Sends once. Throws to retry. Throw `new PermanentDeliveryError(reason)` to fail without retrying. */
  send(deps: Deps, ctx: DeliveryContext): Promise<void>;
}

/** A delivery that can never succeed (e.g. the subscription is gone): marked failed, not retried. */
export class PermanentDeliveryError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'PermanentDeliveryError';
  }
}
