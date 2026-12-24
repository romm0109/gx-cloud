import type {
  CreateApiKeyBody,
  CreateApiKeyResponse,
  ListApiKeysResponse,
} from '@graph-execution-cloud/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, type ApiError } from './client';

export const API_KEYS_KEY = ['api-keys'] as const;

export function useApiKeysQuery() {
  return useQuery<ListApiKeysResponse, ApiError>({
    queryKey: API_KEYS_KEY,
    queryFn: () => apiFetch<ListApiKeysResponse>('/api/v1/api-keys'),
  });
}

/** Creates a key. The response holds the full key; it's shown once and never again. */
export function useCreateApiKey() {
  const qc = useQueryClient();
  return useMutation<CreateApiKeyResponse, ApiError, CreateApiKeyBody>({
    mutationFn: (b) =>
      apiFetch<CreateApiKeyResponse>('/api/v1/api-keys', {
        method: 'POST',
        json: b,
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: API_KEYS_KEY }),
  });
}

/** Revokes (deletes) a key by its `key_…` id. */
export function useRevokeApiKey() {
  const qc = useQueryClient();
  return useMutation<void, ApiError, string>({
    mutationFn: (id) =>
      apiFetch<void>(`/api/v1/api-keys/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: API_KEYS_KEY }),
  });
}
