import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { router } from './router';
import { mockFetch } from './test/render';

vi.mock('./pages/Usage', () => ({
  UsagePage: () => {
    throw new Error('boom');
  },
}));
vi.mock('./pages/legal/LegalPages', () => ({
  PrivacyPage: () => {
    throw new Error('boom');
  },
  TermsPage: () => null,
}));

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderAt(path: string) {
  mockFetch({
    'GET /api/v1/me': () => ({
      status: 200,
      body: {
        id: 'usr_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b',
        email: 'maya@acme.dev',
        emailVerified: true,
        approval: 'approved',
        timezone: null,
        createdAt: '2026-11-19T12:00:00.000Z',
      },
    }),
  });
  const memory = createMemoryRouter(router.routes, { initialEntries: [path] });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={memory} />
    </QueryClientProvider>,
  );
  return memory;
}

it('shows a friendly page inside the app when a page crashes, and leaves it again', async () => {
  const memory = renderAt('/usage');
  expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong');
  expect(screen.queryByText(/boom/)).not.toBeInTheDocument();
  expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
  await userEvent.setup().click(screen.getByRole('link', { name: 'Back to runs' }));
  expect(await screen.findByRole('heading', { name: 'Runs' })).toBeInTheDocument();
  expect(memory.state.location.pathname).toBe('/runs');
});

it('shows it for a crash outside the app shell too', async () => {
  renderAt('/privacy');
  expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong');
  expect(screen.queryByText(/boom/)).not.toBeInTheDocument();
});
