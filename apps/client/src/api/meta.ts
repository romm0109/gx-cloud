import type { MetaResponse } from '@graph-execution-cloud/contracts';
import { useQuery } from '@tanstack/react-query';
import { ApiError, apiUrl, NETWORK_ERROR_MESSAGE } from './client';

export const META_KEY = ['meta'] as const;

/** The server's real URLs (`GET /api/v1/meta`, public: sent without credentials). */
export async function getMeta(): Promise<MetaResponse> {
  let res: Response;
  try {
    res = await fetch(apiUrl('/api/v1/meta'), {
      credentials: 'omit',
      headers: { Accept: 'application/json' },
    });
  } catch {
    throw new ApiError(0, 'network_error', NETWORK_ERROR_MESSAGE);
  }
  if (!res.ok)
    throw new ApiError(res.status, 'network_error', NETWORK_ERROR_MESSAGE);
  try {
    return (await res.json()) as MetaResponse;
  } catch {
    throw new ApiError(res.status, 'network_error', NETWORK_ERROR_MESSAGE);
  }
}

export function useMeta() {
  return useQuery<MetaResponse, ApiError>({
    queryKey: META_KEY,
    queryFn: getMeta,
    staleTime: 5 * 60_000,
  });
}
