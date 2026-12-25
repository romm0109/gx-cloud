import { gitHostText } from '@graph-execution-cloud/contracts';
// Shared notification rendering for the bell dropdown and the notifications page (brief §6.6).
import { useMemo } from 'react';
import { Link } from 'react-router';
import type { ApiError } from '../api/client';
import {
  useMarkRead,
  useNotificationsQuery,
  toAppNotification,
} from '../api/notifications';
import { Icon, type IconName } from './Icon';
import type { AppNotification, NotificationKind } from '../data/types';
import './NotificationItem.css';

type KindTone = 'need' | 'warn' | 'ok' | 'err' | 'neu';

export const KIND: Record<
  NotificationKind,
  { label: string; icon: IconName; tone: KindTone; needsYou?: boolean }
> = {
  input_needed: {
    label: 'Input needed',
    icon: 'alert',
    tone: 'need',
    needsYou: true,
  },
  reminder: { label: 'Reminder', icon: 'clock', tone: 'need', needsYou: true },
  compute_80: {
    label: "80% of today's hours used",
    icon: 'gauge',
    tone: 'warn',
  },
  pr_ready: { label: 'PR ready', icon: 'pr', tone: 'ok' },
  demo_skipped: { label: 'No demo', icon: 'check', tone: 'warn' },
  github_needed: {
    label: gitHostText('Reconnect GitHub'),
    icon: 'lock',
    tone: 'need',
    needsYou: true,
  },
  run_partial: { label: 'Run partly done', icon: 'half', tone: 'warn' },
  sign_in_needed: {
    label: 'Sign-in needed',
    icon: 'lock',
    tone: 'need',
    needsYou: true,
  },
  run_failed: { label: 'Run failed', icon: 'xCircle', tone: 'err' },
  daily_limit: { label: 'Out of hours for today', icon: 'stop', tone: 'neu' },
  low_balance: { label: 'Less than 1 hour left', icon: 'gauge', tone: 'warn' },
  no_balance: { label: 'Out of working hours', icon: 'stop', tone: 'neu' },
  hours_added: { label: 'Hours added', icon: 'plus', tone: 'ok' },
};

/** All notifications, newest first, from the API. `unread` is the badge: the open needs-you items shown in the app. */
export function useNotifications(): {
  items: AppNotification[];
  unread: number;
  isLoading: boolean;
  error: ApiError | null;
} {
  const q = useNotificationsQuery();
  const items = useMemo(() => {
    const now = new Date();
    return (q.data?.items ?? [])
      .filter((n) => n.kind in KIND)
      .map((n) => toAppNotification(n, now));
  }, [q.data]);
  return {
    items,
    unread: q.data?.unreadCount ?? 0,
    isLoading: q.isLoading,
    error: q.error,
  };
}

// ---- Item ----
export function NotificationItem({
  n,
  variant,
  onOpen,
}: {
  n: AppNotification;
  variant: 'menu' | 'page';
  onOpen?: () => void;
}) {
  const k = KIND[n.kind];
  const markRead = useMarkRead();
  if (!k) return null;
  return (
    <li className={`ni ni-${variant}${n.unread ? ' unread' : ''}`}>
      <Link
        to={n.href}
        className="ni-link"
        onClick={() => {
          if (n.unread) markRead.mutate(n.id);
          onOpen?.();
        }}
      >
        <span className={`ni-icon tone-${k.tone}`} aria-hidden="true">
          <Icon
            name={k.icon}
            size={variant === 'menu' ? 14 : 16}
            strokeWidth={2.2}
          />
        </span>
        <span className="ni-body">
          <span className="ni-head">
            <strong className="ni-kind">
              {n.unread && <span className="sr-only">Unread: </span>}
              {k.label}
            </strong>
            <span className="ni-time">{n.time}</span>
          </span>
          <span className="ni-text">{n.text}</span>
        </span>
        <span className="ni-dot" aria-hidden="true" />
      </Link>
    </li>
  );
}
