import {
  NEEDS_YOU_KINDS,
  type ListNotificationsResponse,
  type NotificationDto,
  type NotificationPrefsDto,
  type SetNotificationPrefBody,
} from '@graph-execution-cloud/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AppNotification } from '../data/types';
import { apiFetch, type ApiError } from './client';

export const NOTIFICATIONS_KEY = ['notifications'] as const;
export const NOTIFICATION_PREFS_KEY = ['notification-prefs'] as const;

export function useNotificationsQuery() {
  return useQuery<ListNotificationsResponse, ApiError>({
    queryKey: NOTIFICATIONS_KEY,
    queryFn: () =>
      apiFetch<ListNotificationsResponse>('/api/v1/notifications?limit=50'),
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
  });
}

/** Needs-you items close only when their action is done, never by marking them read. */
export const isNeedsYou = (kind: string): boolean =>
  (NEEDS_YOU_KINDS as readonly string[]).includes(kind);

export function useMarkRead() {
  const qc = useQueryClient();
  return useMutation<void, ApiError, string>({
    mutationFn: (id) =>
      apiFetch<void>(`/api/v1/notifications/${encodeURIComponent(id)}/read`, {
        method: 'POST',
      }),
    onMutate: (id) => {
      qc.setQueryData<ListNotificationsResponse>(NOTIFICATIONS_KEY, (old) => {
        if (!old) return old;
        const hit = old.items.find((n) => n.id === id);
        if (!hit || hit.read) return old;
        return {
          ...old,
          items: old.items.map((n) => (n.id === id ? { ...n, read: true } : n)),
          // The badge counts only the open needs-you items.
          unreadCount:
            hit.inDashboard && isNeedsYou(hit.kind)
              ? Math.max(0, old.unreadCount - 1)
              : old.unreadCount,
        };
      });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: NOTIFICATIONS_KEY }),
  });
}

export function useMarkAllRead() {
  const qc = useQueryClient();
  return useMutation<void, ApiError, void>({
    mutationFn: () =>
      apiFetch<void>('/api/v1/notifications/read-all', { method: 'POST' }),
    onMutate: () => {
      // Like the server: needs-you items stay open, so the badge (which counts only them)
      // doesn't change.
      qc.setQueryData<ListNotificationsResponse>(NOTIFICATIONS_KEY, (old) =>
        old
          ? {
              ...old,
              items: old.items.map((n) =>
                isNeedsYou(n.kind) ? n : { ...n, read: true },
              ),
            }
          : old,
      );
    },
    onSettled: () => qc.invalidateQueries({ queryKey: NOTIFICATIONS_KEY }),
  });
}

export function useNotificationPrefs() {
  return useQuery<NotificationPrefsDto, ApiError>({
    queryKey: NOTIFICATION_PREFS_KEY,
    queryFn: () =>
      apiFetch<NotificationPrefsDto>('/api/v1/settings/notifications'),
  });
}

/** Changes one cell of the grid at once; puts it back if the server refuses. */
export function useSetNotificationPref() {
  const qc = useQueryClient();
  return useMutation<
    NotificationPrefsDto,
    ApiError,
    SetNotificationPrefBody,
    { previous?: NotificationPrefsDto }
  >({
    mutationFn: (body) =>
      apiFetch<NotificationPrefsDto>('/api/v1/settings/notifications', {
        method: 'PUT',
        json: body,
      }),
    onMutate: async ({ kind, channel, enabled }) => {
      await qc.cancelQueries({ queryKey: NOTIFICATION_PREFS_KEY });
      const previous = qc.getQueryData<NotificationPrefsDto>(
        NOTIFICATION_PREFS_KEY,
      );
      if (previous) {
        qc.setQueryData<NotificationPrefsDto>(NOTIFICATION_PREFS_KEY, {
          prefs: {
            ...previous.prefs,
            [kind]: { ...previous.prefs[kind], [channel]: enabled },
          },
        });
      }
      return { previous };
    },
    onError: (_e, _b, ctx) => {
      if (ctx?.previous) qc.setQueryData(NOTIFICATION_PREFS_KEY, ctx.previous);
    },
    onSuccess: (data) => qc.setQueryData(NOTIFICATION_PREFS_KEY, data),
  });
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const pad = (n: number) => String(n).padStart(2, '0');

/** The view the bell and the page render: `HH:mm` today, `D MMM` before, by local date. */
export function toAppNotification(
  dto: NotificationDto,
  now: Date = new Date(),
): AppNotification {
  const d = new Date(dto.createdAt);
  const today =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return {
    id: dto.id,
    kind: dto.kind,
    text: dto.text,
    href: dto.href,
    unread: !dto.read,
    time: today
      ? `${pad(d.getHours())}:${pad(d.getMinutes())}`
      : `${d.getDate()} ${MONTHS[d.getMonth()]}`,
    group: today ? 'today' : 'earlier',
    inDashboard: dto.inDashboard,
  };
}
