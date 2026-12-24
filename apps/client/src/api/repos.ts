import type {
  CreateReviewerBody,
  ListGitHubReposResponse,
  ListReviewersResponse,
  ListReposResponse,
  RepoDto,
  ReviewerDto,
  ReviewerRepoFileResponse,
  UpdateRepoBody,
  UpdateReviewerBody,
} from '@graph-execution-cloud/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, type ApiError } from './client';

export const REPOS_KEY = ['repos'] as const;
export const GITHUB_REPOS_KEY = ['github', 'repos'] as const;

const repoUrl = (id: string) => `/api/v1/repos/${encodeURIComponent(id)}`;

/** The user's GitHub repos, live from GitHub. Only fetched while the picker is open. */
export function useGitHubRepos(enabled: boolean) {
  return useQuery<ListGitHubReposResponse, ApiError>({
    queryKey: GITHUB_REPOS_KEY,
    queryFn: () => apiFetch<ListGitHubReposResponse>('/api/v1/github/repos'),
    enabled,
    staleTime: 0,
  });
}

/** The repos the user selected for gx Cloud. */
export function useRepos(enabled = true) {
  return useQuery<ListReposResponse, ApiError>({
    queryKey: [...REPOS_KEY, 'list'],
    queryFn: () => apiFetch<ListReposResponse>('/api/v1/repos'),
    enabled,
  });
}

export function useRepo(owner: string, name: string) {
  return useQuery<RepoDto, ApiError>({
    queryKey: [
      ...REPOS_KEY,
      'by-name',
      owner.toLowerCase(),
      name.toLowerCase(),
    ],
    queryFn: () =>
      apiFetch<RepoDto>(
        `/api/v1/repos/by-name/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
      ),
  });
}

function useInvalidateRepos() {
  const qc = useQueryClient();
  return () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: REPOS_KEY }),
      qc.invalidateQueries({ queryKey: GITHUB_REPOS_KEY }),
    ]);
}

/** Keeps the by-name cache entry in step with a fresh DTO. */
function useStoreRepo() {
  const qc = useQueryClient();
  return (repo: RepoDto) => {
    const [owner, name] = repo.fullName.toLowerCase().split('/');
    qc.setQueryData<RepoDto>([...REPOS_KEY, 'by-name', owner, name], repo);
  };
}

export function useSelectRepo() {
  const invalidate = useInvalidateRepos();
  return useMutation<RepoDto, ApiError, string>({
    mutationFn: (fullName) =>
      apiFetch<RepoDto>('/api/v1/repos', {
        method: 'POST',
        json: { fullName },
      }),
    onSettled: () => invalidate(),
  });
}

/** Deletes the repo row with its secrets and saved setup. */
export function useUnselectRepo() {
  const invalidate = useInvalidateRepos();
  return useMutation<void, ApiError, string>({
    mutationFn: (id) => apiFetch<void>(repoUrl(id), { method: 'DELETE' }),
    onSettled: () => invalidate(),
  });
}

export function useUpdateRepo(id: string) {
  const invalidate = useInvalidateRepos();
  const store = useStoreRepo();
  return useMutation<RepoDto, ApiError, UpdateRepoBody>({
    mutationFn: (body) =>
      apiFetch<RepoDto>(repoUrl(id), { method: 'PATCH', json: body }),
    onSuccess: (repo) => store(repo),
    onSettled: () => invalidate(),
  });
}

export function usePutSecret(id: string) {
  const invalidate = useInvalidateRepos();
  return useMutation<void, ApiError, { name: string; value: string }>({
    mutationFn: ({ name, value }) =>
      apiFetch<void>(`${repoUrl(id)}/secrets/${encodeURIComponent(name)}`, {
        method: 'PUT',
        json: { value },
      }),
    onSettled: () => invalidate(),
  });
}

export function useDeleteSecret(id: string) {
  const invalidate = useInvalidateRepos();
  return useMutation<void, ApiError, string>({
    mutationFn: (name) =>
      apiFetch<void>(`${repoUrl(id)}/secrets/${encodeURIComponent(name)}`, {
        method: 'DELETE',
      }),
    onSettled: () => invalidate(),
  });
}

export function useClearSetup(id: string) {
  const invalidate = useInvalidateRepos();
  return useMutation<void, ApiError, void>({
    mutationFn: () =>
      apiFetch<void>(`${repoUrl(id)}/setup`, { method: 'DELETE' }),
    onSettled: () => invalidate(),
  });
}

const reviewersKey = (repoId: string) =>
  [...REPOS_KEY, repoId, 'reviewers'] as const;
const reviewersUrl = (repoId: string) => `${repoUrl(repoId)}/reviewers`;

export function useReviewers(repoId: string) {
  return useQuery<ListReviewersResponse, ApiError>({
    queryKey: [...reviewersKey(repoId), 'list'],
    queryFn: () => apiFetch<ListReviewersResponse>(reviewersUrl(repoId)),
  });
}

export function useCreateReviewer(repoId: string) {
  const qc = useQueryClient();
  return useMutation<ReviewerDto, ApiError, CreateReviewerBody>({
    mutationFn: (body) =>
      apiFetch<ReviewerDto>(reviewersUrl(repoId), {
        method: 'POST',
        json: body,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: reviewersKey(repoId) }),
  });
}

export function useUpdateReviewer(repoId: string) {
  const qc = useQueryClient();
  return useMutation<
    ReviewerDto,
    ApiError,
    { id: string; body: UpdateReviewerBody }
  >({
    mutationFn: ({ id, body }) =>
      apiFetch<ReviewerDto>(
        `${reviewersUrl(repoId)}/${encodeURIComponent(id)}`,
        { method: 'PATCH', json: body },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: reviewersKey(repoId) }),
  });
}

/** Deletes a custom reviewer, or resets a built-in to its default. */
export function useDeleteReviewer(repoId: string) {
  const qc = useQueryClient();
  return useMutation<void, ApiError, string>({
    mutationFn: (id) =>
      apiFetch<void>(`${reviewersUrl(repoId)}/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: reviewersKey(repoId) }),
  });
}

/** The reviewer's .md file as read from GitHub on every open (no cache). */
export function useReviewerRepoFile(
  repoId: string,
  reviewerId: string,
  repoFile: string,
  enabled = true,
) {
  return useQuery<ReviewerRepoFileResponse, ApiError>({
    queryKey: [...reviewersKey(repoId), 'file', reviewerId, repoFile],
    queryFn: () =>
      apiFetch<ReviewerRepoFileResponse>(
        `${reviewersUrl(repoId)}/${encodeURIComponent(reviewerId)}/repo-file`,
      ),
    enabled,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
  });
}
