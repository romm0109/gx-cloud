import type {
  GitHubConnectionDto,
  GitHubReturnTo,
} from '@graph-execution-cloud/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, apiUrl, type ApiError } from './client';

export const GITHUB_CONNECTION_KEY = ['github', 'connection'] as const;

/** A full-page link: the server redirects to GitHub, which redirects back to the callback. */
export const githubConnectUrl = (returnTo: GitHubReturnTo = 'settings') =>
  apiUrl(`/api/v1/github/connect?returnTo=${returnTo}`);

export function useGitHubConnection() {
  return useQuery<GitHubConnectionDto, ApiError>({
    queryKey: GITHUB_CONNECTION_KEY,
    queryFn: () => apiFetch<GitHubConnectionDto>('/api/v1/github/connection'),
  });
}

/** Deletes the connection; the server then revokes our access on GitHub. */
export function useDisconnectGitHub() {
  const qc = useQueryClient();
  return useMutation<void, ApiError, void>({
    mutationFn: () =>
      apiFetch<void>('/api/v1/github/connection', { method: 'DELETE' }),
    onSuccess: () =>
      qc.setQueryData<GitHubConnectionDto>(GITHUB_CONNECTION_KEY, {
        connected: false,
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: GITHUB_CONNECTION_KEY }),
  });
}
