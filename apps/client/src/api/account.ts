import type {
  AccountSummary,
  DeleteAccountBody,
} from '@graph-execution-cloud/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, type ApiError } from './client';

/** What deleting the account removes (`GET /api/v1/account/summary`): the run counts. */
export function useAccountSummary() {
  return useQuery<AccountSummary, ApiError>({
    queryKey: ['account', 'summary'],
    queryFn: () => apiFetch<AccountSummary>('/api/v1/account/summary'),
  });
}

/** Deletes the account and all its data (`DELETE /api/v1/account`). The server clears the session. */
export function useDeleteAccount() {
  const queryClient = useQueryClient();
  return useMutation<void, ApiError, DeleteAccountBody>({
    mutationFn: (body) =>
      apiFetch<void>('/api/v1/account', { method: 'DELETE', json: body }),
    onSuccess: () => {
      queryClient.clear();
    },
  });
}
