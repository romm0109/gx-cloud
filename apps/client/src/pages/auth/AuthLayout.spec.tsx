import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach } from 'vitest';
import { LogInPage } from './AuthPages';

function renderLogIn() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      { path: '/login', element: <LogInPage /> },
      { path: '/', element: <p>Home page</p> },
    ],
    { initialEntries: ['/login'] },
  );
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  delete document.documentElement.dataset.theme;
});

describe('AuthLayout', () => {
  it('forces the dark theme and restores no theme on unmount', () => {
    delete document.documentElement.dataset.theme;
    const { unmount } = renderLogIn();
    expect(document.documentElement.dataset.theme).toBe('dark');
    unmount();
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it('forces the dark theme and restores light on unmount', () => {
    document.documentElement.dataset.theme = 'light';
    const { unmount } = renderLogIn();
    expect(document.documentElement.dataset.theme).toBe('dark');
    unmount();
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('shows the brand link home and a single heading', () => {
    renderLogIn();
    expect(screen.getByRole('link', { name: 'gx Cloud (beta)' })).toHaveAttribute(
      'href',
      '/',
    );
    const headings = screen.getAllByRole('heading', { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveTextContent('Log in');
  });
});
