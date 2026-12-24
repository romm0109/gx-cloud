export interface PushSubscriptionKeys {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushSender {
  /** `'gone'` when the push service says the subscription no longer exists (404 or 410). */
  send(
    subscription: PushSubscriptionKeys,
    payload: object,
  ): Promise<'sent' | 'gone'>;
}
