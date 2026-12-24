import type {
  PushPublicKeyResponse,
  PushSubscriptionDto,
  SavePushSubscriptionBody,
} from '@graph-execution-cloud/contracts';
import { useMutation, useQuery } from '@tanstack/react-query';
import { apiFetch, type ApiError } from './client';

export const PUSH_PUBLIC_KEY_KEY = ['push-public-key'] as const;

export const fetchPushPublicKey = () =>
  apiFetch<PushPublicKeyResponse>('/api/v1/push/public-key');

export const savePushSubscription = (body: SavePushSubscriptionBody) =>
  apiFetch<PushSubscriptionDto>('/api/v1/push/subscriptions', {
    method: 'POST',
    json: body,
  });

export const deletePushSubscription = (endpoint: string) =>
  apiFetch<void>('/api/v1/push/subscriptions', {
    method: 'DELETE',
    json: { endpoint },
  });

export function usePushPublicKey(enabled = true) {
  return useQuery<PushPublicKeyResponse, ApiError>({
    queryKey: PUSH_PUBLIC_KEY_KEY,
    queryFn: fetchPushPublicKey,
    staleTime: Infinity,
    enabled,
  });
}

export function useSavePushSubscription() {
  return useMutation<PushSubscriptionDto, ApiError, SavePushSubscriptionBody>({
    mutationFn: savePushSubscription,
  });
}

export function useDeletePushSubscription() {
  return useMutation<void, ApiError, string>({
    mutationFn: deletePushSubscription,
  });
}
