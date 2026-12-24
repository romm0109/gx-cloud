import { notificationPrefs, type Db, type Tx } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { NotificationChannel, NotificationKind } from './service.js';

export type PrefsGrid = Record<
  NotificationKind,
  Record<NotificationChannel, boolean>
>;

/** PRD 7.15: email and dashboard for everything, push for what needs the user, Slack off. */
export const DEFAULT_CHANNELS: PrefsGrid = {
  input_needed: { email: true, dashboard: true, push: true, slack: false },
  reminder: { email: true, dashboard: true, push: true, slack: false },
  sign_in_needed: { email: true, dashboard: true, push: false, slack: false },
  compute_80: { email: true, dashboard: true, push: false, slack: false },
  pr_ready: { email: true, dashboard: true, push: true, slack: false },
  demo_skipped: { email: true, dashboard: true, push: false, slack: false },
  github_needed: { email: true, dashboard: true, push: true, slack: false },
  run_partial: { email: true, dashboard: true, push: false, slack: false },
  run_failed: { email: true, dashboard: true, push: false, slack: false },
  daily_limit: { email: true, dashboard: true, push: false, slack: false },
  low_balance: { email: true, dashboard: true, push: false, slack: false },
  no_balance: { email: true, dashboard: true, push: false, slack: false },
  hours_added: { email: true, dashboard: true, push: false, slack: false },
  // PRD §7.3: dashboard + email on.
};

export function isDefault(
  kind: NotificationKind,
  channel: NotificationChannel,
  enabled: boolean,
): boolean {
  return DEFAULT_CHANNELS[kind][channel] === enabled;
}

function cloneDefaults(): PrefsGrid {
  return Object.fromEntries(
    Object.entries(DEFAULT_CHANNELS).map(([k, v]) => [k, { ...v }]),
  ) as PrefsGrid;
}

/** Defaults overlaid with the user's notification_prefs rows. */
export async function resolvePrefs(
  db: Db | Tx,
  userId: string,
): Promise<PrefsGrid> {
  const rows = await db
    .select({
      kind: notificationPrefs.kind,
      channel: notificationPrefs.channel,
      enabled: notificationPrefs.enabled,
    })
    .from(notificationPrefs)
    .where(eq(notificationPrefs.userId, userId));
  const grid = cloneDefaults();
  for (const r of rows) {
    const row = grid[r.kind];
    if (row) row[r.channel] = r.enabled;
  }
  return grid;
}
