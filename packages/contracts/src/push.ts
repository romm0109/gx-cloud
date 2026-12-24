import { z } from 'zod';

export const PushPublicKeyResponse = z.object({ publicKey: z.string() });
export type PushPublicKeyResponse = z.infer<typeof PushPublicKeyResponse>;

/**
 * The browser push services: FCM (Chrome, Brave, Opera, Samsung), Mozilla (Firefox),
 * Apple (Safari) and WNS (Edge). The server POSTs to a subscription's endpoint, so any
 * other host is refused: an arbitrary URL would let a user make the server call
 * internal addresses (SSRF).
 */
const PUSH_SERVICE_HOSTS = [
  'fcm.googleapis.com',
  'android.googleapis.com',
  'push.services.mozilla.com',
  'push.apple.com',
  'notify.windows.com',
];

/** True for an `https://` URL on a known push service, on the default port. */
export function isPushServiceEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password)
    return false;
  const host = url.hostname.toLowerCase();
  return PUSH_SERVICE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/** What `PushSubscription.toJSON()` gives, plus a device label. */
export const SavePushSubscriptionBody = z.object({
  endpoint: z
    .string()
    .max(2000)
    .refine(
      isPushServiceEndpoint,
      'The endpoint must be an https URL of a browser push service.',
    ),
  keys: z.object({
    p256dh: z.string().min(1).max(500),
    auth: z.string().min(1).max(500),
  }),
  label: z.string().trim().max(60).optional(),
});
export type SavePushSubscriptionBody = z.infer<typeof SavePushSubscriptionBody>;

/** One device. Never carries the endpoint or the keys. `createdAt`, `lastUsedAt` are ISO. */
export const PushSubscriptionDto = z.object({
  id: z.string(),
  label: z.string().nullable(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
});
export type PushSubscriptionDto = z.infer<typeof PushSubscriptionDto>;

export const ListPushSubscriptionsResponse = z.object({
  items: z.array(PushSubscriptionDto),
});
export type ListPushSubscriptionsResponse = z.infer<
  typeof ListPushSubscriptionsResponse
>;

export const DeletePushSubscriptionBody = z.object({
  endpoint: z.string().min(1).max(2000),
});
export type DeletePushSubscriptionBody = z.infer<
  typeof DeletePushSubscriptionBody
>;
