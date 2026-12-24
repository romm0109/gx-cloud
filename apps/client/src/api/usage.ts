import type {
  HoursBalanceView,
  UsageEntriesResponse,
  UsageView,
} from '@graph-execution-cloud/contracts';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { apiFetch, type ApiError } from './client';

export const USAGE_KEY = ['usage'] as const;
export const USAGE_BALANCE_KEY = ['usage-balance'] as const;
export const USAGE_ENTRIES_KEY = ['usage-entries'] as const;

/** How many ledger entries a page of `/usage/entries` holds. */
export const USAGE_ENTRIES_PAGE = 20;

/** The Usage page: the hour balance and active runs, the hour grants, the plan's limits and the latest 5 entries of working time by day. */
export function useUsage({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<UsageView, ApiError>({
    queryKey: USAGE_KEY,
    enabled,
    queryFn: () => apiFetch<UsageView>('/api/v1/usage'),
    refetchInterval: 30_000,
  });
}

/** The hour balance and the active runs: `GET /api/v1/usage/balance`. */
export function useHoursBalance({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<HoursBalanceView, ApiError>({
    queryKey: USAGE_BALANCE_KEY,
    enabled,
    queryFn: () => apiFetch<HoursBalanceView>('/api/v1/usage/balance'),
    refetchInterval: 30_000,
  });
}

/** The whole 30-day ledger, 20 entries a page, once "Show more" is clicked. */
export function useUsageEntries({ enabled }: { enabled: boolean }) {
  return useInfiniteQuery<UsageEntriesResponse, ApiError>({
    queryKey: USAGE_ENTRIES_KEY,
    enabled,
    initialPageParam: null,
    queryFn: ({ pageParam }) => {
      const q = new URLSearchParams({ limit: String(USAGE_ENTRIES_PAGE) });
      if (typeof pageParam === 'string') q.set('cursor', pageParam);
      return apiFetch<UsageEntriesResponse>(`/api/v1/usage/entries?${q}`);
    },
    getNextPageParam: (last) => last.nextCursor,
  });
}
