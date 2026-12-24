import { isPushServiceEndpoint } from '@graph-execution-cloud/contracts';
import * as webpush from 'web-push';
import type { PushSender, PushSubscriptionKeys } from './types.js';

export class WebPushSender implements PushSender {
  constructor(
    private readonly vapid: {
      publicKey: string;
      privateKey: string;
      subject: string;
    },
  ) {}

  async send(
    subscription: PushSubscriptionKeys,
    payload: object,
  ): Promise<'sent' | 'gone'> {
    // Rows saved before the push-service check: never POST to them, drop them.
    if (!isPushServiceEndpoint(subscription.endpoint)) return 'gone';
    try {
      await webpush.sendNotification(subscription, JSON.stringify(payload), {
        vapidDetails: this.vapid,
        TTL: 60 * 60,
      });
      return 'sent';
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) return 'gone';
      throw err;
    }
  }
}

export class MemoryPushSender implements PushSender {
  readonly sent: { subscription: PushSubscriptionKeys; payload: object }[] = [];
  /** Endpoints that answer `'gone'`. */
  readonly goneEndpoints = new Set<string>();

  async send(
    subscription: PushSubscriptionKeys,
    payload: object,
  ): Promise<'sent' | 'gone'> {
    if (this.goneEndpoints.has(subscription.endpoint)) return 'gone';
    this.sent.push({ subscription, payload });
    return 'sent';
  }
}
