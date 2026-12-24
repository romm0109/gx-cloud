import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { vi } from 'vitest';
import { mockFetch } from '../test/render';
import { OnboardingLayout } from './OnboardingLayout';

function renderLayout() {
  const router = createMemoryRouter(
    [
      {
        path: '/onboarding',
        element: (
          <OnboardingLayout>
            <p>child</p>
          </OnboardingLayout>
        ),
      },
      { path: '/login', element: <p>Login marker</p> },
    ],
    { initialEntries: ['/onboarding'] },
  );
  const result = render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
        })
      }
    >
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { ...result, router };
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.theme;
});

describe('OnboardingLayout', () => {
  it('shows the brand link, Log out and the child, without the app shell', () => {
    mockFetch({});
    renderLayout();
    expect(screen.getByRole('link', { name: 'gx Cloud (beta)' })).toHaveAttribute('href', '/');
    expect(screen.getByRole('button', { name: 'Log out' })).toBeInTheDocument();
    expect(screen.getByText('child')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Main' })).not.toBeInTheDocument();
  });

  it('forces the dark theme while mounted and restores it on unmount', () => {
    mockFetch({});
    document.documentElement.dataset.theme = 'light';
    const { unmount } = renderLayout();
    expect(document.documentElement.dataset.theme).toBe('dark');
    unmount();
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('logs out and lands on /login', async () => {
    const fetchMock = mockFetch({
      'POST /api/v1/auth/logout': () => ({ status: 204 }),
    });
    const { router } = renderLayout();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Log out' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(screen.getByText('Login marker')).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url).endsWith('/api/v1/auth/logout') && init?.method === 'POST',
      ),
    ).toBe(true);
  });
});
