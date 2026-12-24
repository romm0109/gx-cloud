import { ApiErrorBody } from '@graph-execution-cloud/contracts';
import { QueryClient } from '@tanstack/react-query';

/**
 * Where the API lives. Empty in dev (the Vite proxy serves `/api` on the same origin); in
 * production the dashboard (`app.<domain>`) calls `api.<domain>`, set at build time.
 */
export const API_URL: string = (import.meta.env.VITE_API_URL ?? '').replace(
  /\/+$/,
  '',
);

/** The absolute URL of an API path (`/api/v1/...`). */
export const apiUrl = (path: string): string => `${API_URL}${path}`;

export const NETWORK_ERROR_MESSAGE =
  "Couldn't reach gx Cloud. Check your connection and try again.";

export class ApiError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export type ApiFetchInit = RequestInit & { json?: unknown };

/**
 * Calls the API with the session cookie, sends and parses JSON, and throws
 * `ApiError` built from the server's error body.
 */
export async function apiFetch<T>(
  path: string,
  init: ApiFetchInit = {},
): Promise<T> {
  const { json, headers, ...rest } = init;
  const h = new Headers(headers);
  if (json !== undefined) h.set('Content-Type', 'application/json');
  if (!h.has('Accept')) h.set('Accept', 'application/json');

  let res: Response;
  try {
    res = await fetch(apiUrl(path), {
      ...rest,
      headers: h,
      credentials: 'include',
      body: json !== undefined ? JSON.stringify(json) : rest.body,
    });
  } catch {
    throw new ApiError(0, 'network_error', NETWORK_ERROR_MESSAGE);
  }

  if (res.status === 204) return undefined as T;

  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
    if (res.ok)
      throw new ApiError(res.status, 'network_error', NETWORK_ERROR_MESSAGE);
  }

  if (!res.ok) {
    const parsed = ApiErrorBody.safeParse(body);
    if (parsed.success) {
      const { code, message, details } = parsed.data.error;
      if (res.status === 401 && code === 'not_logged_in') onSessionLost();
      throw new ApiError(res.status, code, message, details);
    }
    throw new ApiError(res.status, 'network_error', NETWORK_ERROR_MESSAGE);
  }
  return body as T;
}

/** The session ended (expired, logged out elsewhere): drop the user so `RequireAuth` redirects to /login. */
function onSessionLost(): void {
  queryClient.setQueryData(['me'], undefined);
  void queryClient.invalidateQueries({ queryKey: ['me'] });
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (n, e) =>
        !(e instanceof ApiError && e.status > 0 && e.status < 500) && n < 2,
      refetchOnWindowFocus: false,
    },
  },
});
