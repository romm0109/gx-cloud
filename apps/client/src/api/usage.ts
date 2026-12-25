import type {
  UsageEntriesResponse,
  UsageView,
} from '@graph-execution-cloud/contracts';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { apiFetch, type ApiError } from './client';

export const USAGE_KEY = ['usage'] as const;
export const USAGE_ENTRIES_KEY = ['usage-entries'] as const;

/** How many ledger entries a page of `/usage/entries` holds. */
export const USAGE_ENTRIES_PAGE = 20;

/** The Usage page: the active runs and the latest 5 entries of working time by day. */
export function useUsage({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<UsageView, ApiError>({
    queryKey: USAGE_KEY,
    enabled,
    queryFn: () => apiFetch<UsageView>('/api/v1/usage'),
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
