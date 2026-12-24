import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { mockFetch } from '../../test/render';
import { LogInPage } from './AuthPages';

const ME = {
  id: 'usr_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b',
  email: 'maya@acme.dev',
  emailVerified: true,
  approval: 'approved',
  timezone: null,
  createdAt: '2026-11-19T12:00:00.000Z',
};

function renderLogIn(state?: unknown, search = '') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      { path: '/login', element: <LogInPage /> },
      { path: '/home', element: <p>Home page</p> },
      { path: '/runs', element: <p>Runs page</p> },
      { path: '/settings', element: <p>Settings page</p> },
    ],
    { initialEntries: [{ pathname: '/login', search, state }] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router, queryClient };
}

async function fillAndSubmit(email: string, password: string) {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('Email'), email);
  await user.type(screen.getByLabelText('Password'), password);
  await user.click(screen.getByRole('button', { name: 'Log in' }));
}

describe('LogInPage', () => {
  it('logs in and goes home, which sends to onboarding or the runs', async () => {
    const fetchMock = mockFetch({
      'POST /api/v1/auth/login': () => ({ status: 200, body: ME }),
    });
    const { router, queryClient } = renderLogIn();
    await fillAndSubmit('maya@acme.dev', 'short');

    expect(await screen.findByText('Home page')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/home');
    const calls = fetchMock.mock.calls.filter(
      (c) => c[0] !== '/api/v1/auth/methods',
    );
    expect(calls[0]![0]).toBe('/api/v1/auth/login');
    expect(
      JSON.parse(String((calls[0]![1] as RequestInit).body)),
    ).toEqual({
      email: 'maya@acme.dev',
      password: 'short',
    });
    expect(queryClient.getQueryData(['me'])).toEqual(ME);
  });

  it('returns to the page it came from', async () => {
    mockFetch({ 'POST /api/v1/auth/login': () => ({ status: 200, body: ME }) });
    const { router } = renderLogIn({ from: '/settings' });
    await fillAndSubmit('maya@acme.dev', 'a long enough password');

    expect(await screen.findByText('Settings page')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/settings');
  });

  it('ignores a `from` that is not a same-site path', async () => {
    mockFetch({ 'POST /api/v1/auth/login': () => ({ status: 200, body: ME }) });
    const { router } = renderLogIn({ from: '//evil.example' });
    await fillAndSubmit('maya@acme.dev', 'a long enough password');
    await waitFor(() => expect(router.state.location.pathname).toBe('/home'));
  });

  it('shows the wrong-credentials banner on 401 invalid_credentials', async () => {
    mockFetch({
      'POST /api/v1/auth/login': () => ({
        status: 401,
        body: {
          error: {
            code: 'invalid_credentials',
            message: 'Email or password is wrong.',
          },
        },
      }),
    });
    const { router } = renderLogIn();
    await fillAndSubmit('maya@acme.dev', 'a long enough password');

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Email or password is wrong.',
    );
    expect(router.state.location.pathname).toBe('/login');
  });

  it('shows any other API error in the banner', async () => {
    mockFetch({
      'POST /api/v1/auth/login': () => ({
        status: 403,
        body: {
          error: {
            code: 'account_suspended',
            message: 'This account is suspended. Contact support.',
          },
        },
      }),
    });
    renderLogIn();
    await fillAndSubmit('maya@acme.dev', 'a long enough password');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This account is suspended. Contact support.',
    );
  });

  it('renders the provider buttons', () => {
    renderLogIn();
    expect(
      screen.getByRole('link', { name: 'Continue with Google' }),
    ).toHaveAttribute('href', '/api/v1/auth/google/start?intent=login');
    expect(
      screen.getByRole('link', { name: 'Continue with GitHub' }),
    ).toHaveAttribute('href', '/api/v1/auth/github/start?intent=login');
  });

  it('shows a provider error from the query as an alert', () => {
    renderLogIn(undefined, '?auth_error=cancelled&provider=google');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Google sign-in was cancelled.',
    );
  });

  it('ignores an unknown auth_error code', () => {
    renderLogIn(undefined, '?auth_error=bogus&provider=google');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('carries the error from a /connect redirect and keeps next clean', () => {
    renderLogIn({
      from: '/connect/abc?auth_error=cancelled&provider=github',
    });
    expect(screen.getByRole('alert')).toHaveTextContent(
      'GitHub sign-in was cancelled.',
    );
    expect(
      screen.getByRole('link', { name: 'Continue with GitHub' }),
    ).toHaveAttribute(
      'href',
      '/api/v1/auth/github/start?intent=login&next=%2Fconnect%2Fabc',
    );
  });

  it('uses ?next for the buttons and for password log-in', async () => {
    mockFetch({ 'POST /api/v1/auth/login': () => ({ status: 200, body: ME }) });
    const { router } = renderLogIn(undefined, '?next=%2Fsettings');
    expect(
      screen.getByRole('link', { name: 'Continue with Google' }),
    ).toHaveAttribute(
      'href',
      '/api/v1/auth/google/start?intent=login&next=%2Fsettings',
    );
    await fillAndSubmit('maya@acme.dev', 'a long enough password');
    await waitFor(() => expect(router.state.location.pathname).toBe('/settings'));
  });

  it.each(['//evil.example', '/\\evil.example', '/\t/evil.example'])(
    'ignores a ?next that is not a same-site path: %j',
    (next) => {
      renderLogIn(undefined, `?next=${encodeURIComponent(next)}`);
      expect(
        screen.getByRole('link', { name: 'Continue with GitHub' }),
      ).toHaveAttribute('href', '/api/v1/auth/github/start?intent=login');
    },
  );
});
