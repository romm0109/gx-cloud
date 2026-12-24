// Bell with unread count and a dropdown of recent notifications (screens/Notifications.dc.html).
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { Icon } from './Icon';
import { useMarkAllRead } from '../api/notifications';
import { KIND, NotificationItem, useNotifications } from './NotificationItem';
import { useLayoutMode } from '../layout/useLayoutMode';
import './NotificationBell.css';

export function NotificationBell({ variant = 'bell' }: { variant?: 'bell' | 'rail' }) {
  const { items, unread: count } = useNotifications();
  const markAllRead = useMarkAllRead();
  // Needs-you items stay open until their action is done; Mark all read can't close them.
  const markable = items.some((n) => n.unread && !KIND[n.kind].needsYou);
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const rail = variant === 'rail';
  const location = useLocation();

  const mode = useLayoutMode();
  const current = location.pathname.startsWith('/notifications');

  useEffect(() => setOpen(false), [location.pathname]);
  useEffect(() => setOpen(false), [mode]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node))
        setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        button.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="nb" ref={wrap}>
      <button
        ref={button}
        type="button"
        className={rail ? 'shell-icon-btn rail-bell-btn' : 'shell-icon-btn'}
        aria-label={count ? `Notifications, ${count} need you` : 'Notifications'}
        aria-current={rail && current ? 'page' : undefined}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="bell" size={rail ? 22 : 20} strokeWidth={1.8} />
        {count > 0 && (
          <span className="shell-badge" aria-hidden="true">
            {count}
          </span>
        )}
      </button>
      {open && (
        <div className="nb-scrim fade-in" aria-hidden="true" onClick={() => setOpen(false)} />
      )}
      {open && (
        <section
          id={panelId}
          className="nb-panel fade-in"
          aria-label="Notifications menu"
        >
          <div className="nb-head">
            <strong className="grow" style={{ fontSize: 14 }}>
              Notifications
            </strong>
            {markable && (
              <button
                type="button"
                className="nb-link-btn"
                onClick={() => markAllRead.mutate()}
              >
                Mark all read
              </button>
            )}
          </div>
          <ul className="nb-list">
            {items.slice(0, 4).map((n) => (
              <NotificationItem
                key={n.id}
                n={n}
                variant="menu"
                onOpen={() => setOpen(false)}
              />
            ))}
          </ul>
          <Link
            to="/notifications"
            className="nb-all"
            onClick={() => setOpen(false)}
          >
            See all notifications
          </Link>
        </section>
      )}
    </div>
  );
}
