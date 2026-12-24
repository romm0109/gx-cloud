// Notifications page (brief §6.6; screens/Notifications.dc.html, NotificationsMobile.dc.html).
import { usePageActions } from '../layout/PageActions';
import { useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router';
import { Icon } from '../components/Icon';
import { useMarkAllRead } from '../api/notifications';
import {
  KIND,
  NotificationItem,
  useNotifications,
} from '../components/NotificationItem';
import { EmptyState, InlineError, Skeleton } from '../components/ui';
import type { AppNotification } from '../data/types';
import './Notifications.css';

type Filter = 'all' | 'unread' | 'needs';

const FILTERS: {
  id: Filter;
  label: (unread: number) => string;
  test: (n: AppNotification) => boolean;
}[] = [
  { id: 'all', label: () => 'All', test: () => true },
  { id: 'unread', label: (u) => `Unread · ${u}`, test: (n) => n.unread },
  {
    // Only open items: an item closes (is read) once its action is done.
    id: 'needs',
    label: () => 'Needs you',
    test: (n) => n.unread && !!KIND[n.kind].needsYou,
  },
];

export function NotificationsPage() {
  const { items, isLoading, error } = useNotifications();
  const unread = items.filter((n) => n.unread).length;
  // Mark all read leaves needs-you items open, so it is offered only when it can change something.
  const markable = items.some((n) => n.unread && !KIND[n.kind].needsYou);
  const markAllRead = useMarkAllRead();
  usePageActions(
    markable
      ? [
          {
            id: 'notifications-read-all',
            label: 'Mark read',
            longLabel: 'Mark all read',
            icon: 'checkAll',
            onSelect: () => markAllRead.mutate(),
          },
        ]
      : [],
  );
  const [filter, setFilter] = useState<Filter>('all');
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const shown = items.filter(FILTERS.find((f) => f.id === filter)!.test);
  const groups = [
    {
      id: 'today',
      title: 'Today',
      list: shown.filter((n) => n.group === 'today'),
    },
    {
      id: 'earlier',
      title: 'Earlier',
      list: shown.filter((n) => n.group === 'earlier'),
    },
  ].filter((g) => g.list.length > 0);

  const onTabKey = (e: KeyboardEvent, i: number) => {
    const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!d && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const n = FILTERS.length;
    const j = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (i + d + n) % n;
    setFilter(FILTERS[j].id);
    tabs.current[j]?.focus();
  };

  return (
    <div className="np">
      <div className="np-head">
        <Link to="/runs" className="np-back" aria-label="Back">
          <Icon
            name="chevronRight"
            size={20}
            style={{ transform: 'rotate(180deg)' }}
          />
        </Link>
        <h1 className="np-title">Notifications</h1>
        {markable && (
          <button
            type="button"
            className="np-mark page-action-inline"
            onClick={() => markAllRead.mutate()}
          >
            Mark all read
          </button>
        )}
        <Link to="/settings#notifications" className="np-settings">
          Notification settings
        </Link>
      </div>

      <div role="tablist" aria-label="Filter" className="np-tabs">
        {FILTERS.map((f, i) => (
          <button
            key={f.id}
            ref={(el) => {
              tabs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`np-tab-${f.id}`}
            aria-selected={filter === f.id}
            aria-controls="np-panel"
            tabIndex={filter === f.id ? 0 : -1}
            onClick={() => setFilter(f.id)}
            onKeyDown={(e) => onTabKey(e, i)}
          >
            {f.label(unread)}
          </button>
        ))}
      </div>

      <div
        id="np-panel"
        role="tabpanel"
        aria-labelledby={`np-tab-${filter}`}
        aria-live="polite"
        className="np-panel"
      >
        {isLoading && <Skeleton lines={4} />}
        {error && !isLoading && <InlineError>{error.message}</InlineError>}
        {!isLoading && !error && groups.length === 0 && (
          <div className="np-empty">
            <EmptyState icon="bell" title="You're all caught up">
              {filter === 'unread'
                ? 'No unread notifications.'
                : 'Nothing needs you right now.'}
            </EmptyState>
          </div>
        )}
        {groups.map((g) => (
          <section
            key={g.id}
            aria-labelledby={`np-g-${g.id}`}
            className="np-group"
          >
            <h2 id={`np-g-${g.id}`} className="np-gtitle">
              {g.title}
            </h2>
            <ul className="np-list">
              {g.list.map((n) => (
                <NotificationItem key={n.id} n={n} variant="page" />
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
