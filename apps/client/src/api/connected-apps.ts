import type { ListConnectedAppsResponse } from '@graph-execution-cloud/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, type ApiError } from './client';

export const CONNECTED_APPS_KEY = ['connected-apps'] as const;

/** The MCP apps the user approved through OAuth. */
export function useConnectedAppsQuery() {
  return useQuery<ListConnectedAppsResponse, ApiError>({
    queryKey: CONNECTED_APPS_KEY,
    queryFn: () =>
      apiFetch<ListConnectedAppsResponse>('/api/v1/connected-apps'),
  });
}

/** Disconnects an app by its grant id: its tokens stop working at once. */
export function useDisconnectApp() {
  const qc = useQueryClient();
  return useMutation<void, ApiError, string>({
    mutationFn: (id) =>
      apiFetch<void>(`/api/v1/connected-apps/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: CONNECTED_APPS_KEY }),
  });
}
