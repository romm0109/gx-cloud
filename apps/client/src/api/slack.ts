import type {
  ConnectSlackBody,
  SlackConnectionDto,
} from '@graph-execution-cloud/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, type ApiError } from './client';

export const SLACK_KEY = ['slack'] as const;

/** Pass `enabled: false` while `features.slack` is off: the route answers 404 `slack_disabled` then. */
export function useSlackConnection(opts: { enabled?: boolean } = {}) {
  return useQuery<SlackConnectionDto, ApiError>({
    queryKey: SLACK_KEY,
    queryFn: () => apiFetch<SlackConnectionDto>('/api/v1/settings/slack'),
    enabled: opts.enabled ?? true,
  });
}

/** The server sends a test message first and refuses the URL if Slack doesn't take it. */
export function useConnectSlack() {
  const qc = useQueryClient();
  return useMutation<SlackConnectionDto, ApiError, ConnectSlackBody>({
    mutationFn: (body) =>
      apiFetch<SlackConnectionDto>('/api/v1/settings/slack', {
        method: 'PUT',
        json: body,
      }),
    onSuccess: (data) => qc.setQueryData(SLACK_KEY, data),
  });
}

export function useDisconnectSlack() {
  const qc = useQueryClient();
  return useMutation<void, ApiError, void>({
    mutationFn: () =>
      apiFetch<void>('/api/v1/settings/slack', { method: 'DELETE' }),
    onSuccess: () =>
      qc.setQueryData<SlackConnectionDto>(SLACK_KEY, { connected: false }),
    onSettled: () => qc.invalidateQueries({ queryKey: SLACK_KEY }),
  });
}
