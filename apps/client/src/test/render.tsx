import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { vi } from 'vitest';

/** Renders `ui` at `route` (matched by `path`) inside a fresh QueryClient and a memory router. */
export function renderWithProviders(
  ui: ReactElement,
  { route = '/', path = '/' }: { route?: string; path?: string } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter([{ path, element: ui }], {
    initialEntries: [route],
  });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { ...result, queryClient, router };
}

export type MockRoute = (init: RequestInit & { url: string }) => {
  status: number;
  body?: unknown;
};

/**
 * Stubs `globalThis.fetch`, keyed by `"METHOD /path"` (query string ignored).
 * An unknown route answers 404 with an error body. Returns the mock to inspect calls.
 */
export function mockFetch(routes: Record<string, MockRoute>) {
  const fn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (init.method ?? 'GET').toUpperCase();
    const path = new URL(url, 'http://localhost').pathname;
    const handler = routes[`${method} ${path}`];
    if (!handler) {
      return new Response(
        JSON.stringify({
          error: {
            code: 'not_found',
            message: `No mock for ${method} ${path}`,
          },
        }),
        {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    }
    const { status, body } = handler({ ...init, url });
    if (status === 204 || body === undefined)
      return new Response(null, { status });
    return new Response(
      typeof body === 'string' ? body : JSON.stringify(body),
      {
        status,
        headers: {
          'Content-Type':
            typeof body === 'string' ? 'text/plain' : 'application/json',
        },
      },
    );
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}
