import { z } from 'zod';

export const NOTIFICATION_KIND_VALUES = [
  'input_needed',
  'reminder',
  'sign_in_needed',
  'compute_80',
  'pr_ready',
  'demo_skipped',
  'run_partial',
  'run_failed',
  'github_needed',
  'daily_limit',
  'low_balance',
  'no_balance',
  'hours_added',
] as const;
export const NOTIFICATION_CHANNEL_VALUES = [
  'email',
  'dashboard',
  'push',
  'slack',
] as const;

export const NotificationKindSchema = z.enum(NOTIFICATION_KIND_VALUES);
export type NotificationKind = z.infer<typeof NotificationKindSchema>;

export const NotificationChannelSchema = z.enum(NOTIFICATION_CHANNEL_VALUES);
export type NotificationChannel = z.infer<typeof NotificationChannelSchema>;

/** The kinds that ask the user to act: "Needs you" and the badge show them while unread. */
export const NEEDS_YOU_KINDS = [
  'input_needed',
  'reminder',
  'github_needed',
  'sign_in_needed',
] as const satisfies readonly NotificationKind[];

/** One notification. `id` is `ntf_…`, `runId` is `run_…`, `createdAt` is ISO. */
export const NotificationDto = z.object({
  id: z.string(),
  kind: NotificationKindSchema,
  text: z.string(),
  href: z.string(),
  runId: z.string().nullable(),
  createdAt: z.string(),
  read: z.boolean(),
  inDashboard: z.boolean(),
});
export type NotificationDto = z.infer<typeof NotificationDto>;

export const ListNotificationsResponse = z.object({
  items: z.array(NotificationDto),
  unreadCount: z.number().int(),
  nextBefore: z.string().nullable(),
});
export type ListNotificationsResponse = z.infer<
  typeof ListNotificationsResponse
>;

export const ListNotificationsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  /** An `ntf_…` id: returns the notifications older than it. */
  before: z.string().optional(),
  /** `needs`: only the open needs-you items (unread `input_needed`, `reminder`, `github_needed`, `sign_in_needed`). */
  filter: z.enum(['all', 'needs']).default('all'),
});
export type ListNotificationsQuery = z.infer<typeof ListNotificationsQuery>;

export type NotificationPrefsGrid = Record<
  NotificationKind,
  Record<NotificationChannel, boolean>
>;

export const NotificationPrefsDto = z.object({
  prefs: z.record(
    NotificationKindSchema,
    z.record(NotificationChannelSchema, z.boolean()),
  ),
});
export type NotificationPrefsDto = { prefs: NotificationPrefsGrid };

export const SetNotificationPrefBody = z.object({
  kind: NotificationKindSchema,
  channel: NotificationChannelSchema,
  enabled: z.boolean(),
});
export type SetNotificationPrefBody = z.infer<typeof SetNotificationPrefBody>;
