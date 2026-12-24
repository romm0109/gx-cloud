import type {
  InteractionDetails,
  InteractionRedirect,
} from '@graph-execution-cloud/contracts';
import { useMutation, useQuery } from '@tanstack/react-query';
import { apiFetch, type ApiError } from './client';

export type InteractionDecision = 'confirm' | 'abort';

const interactionPath = (uid: string) =>
  `/oidc/interaction/${encodeURIComponent(uid)}`;

/** The app asking to connect and the logged-in user's email, for the Allow page. */
export function useInteractionDetails(uid: string) {
  return useQuery<InteractionDetails, ApiError>({
    queryKey: ['oauth-interaction', uid],
    queryFn: () =>
      apiFetch<InteractionDetails>(`${interactionPath(uid)}/details`),
    retry: false,
  });
}

/** Allows (`confirm`) or cancels (`abort`) the connection; answers where to send the browser. */
export function useInteractionDecision(uid: string) {
  return useMutation<InteractionRedirect, ApiError, InteractionDecision>({
    mutationFn: (decision) =>
      apiFetch<InteractionRedirect>(`${interactionPath(uid)}/${decision}`, {
        method: 'POST',
      }),
  });
}
