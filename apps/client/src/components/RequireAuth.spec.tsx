import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router';
import { mockFetch } from '../test/render';
import { RequireAuth } from './RequireAuth';

const ME = {
  id: 'usr_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b',
  email: 'maya@acme.dev',
  emailVerified: true,
  approval: 'approved',
  timezone: null,
  createdAt: '2026-11-19T12:00:00.000Z',
};

function LoginProbe() {
  const loc = useLocation();
  return (
    <p>Log in page from {(loc.state as { from?: string } | null)?.from}</p>
  );
}

function renderGuarded(route = '/runs?status=active', allowSuspended = false) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      { path: '/login', element: <LoginProbe /> },
      {
        path: '/runs',
        element: (
          <RequireAuth allowSuspended={allowSuspended}>
            <p>Protected runs</p>
          </RequireAuth>
        ),
      },
    ],
    { initialEntries: [route] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router };
}

describe('RequireAuth', () => {
  it('redirects to /login on 401, remembering where it came from', async () => {
    mockFetch({
      'GET /api/v1/me': () => ({
        status: 401,
        body: {
          error: { code: 'not_logged_in', message: 'Log in to continue.' },
        },
      }),
    });
    const { router } = renderGuarded();
    expect(
      await screen.findByText('Log in page from /runs?status=active'),
    ).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/login');
    expect(screen.queryByText('Protected runs')).not.toBeInTheDocument();
  });

  it('renders its children when logged in', async () => {
    mockFetch({ 'GET /api/v1/me': () => ({ status: 200, body: ME }) });
    renderGuarded();
    expect(await screen.findByText('Protected runs')).toBeInTheDocument();
  });

  it('shows other errors with a Try again button', async () => {
    let calls = 0;
    mockFetch({
      'GET /api/v1/me': () =>
        ++calls === 1
          ? {
              status: 500,
              body: {
                error: {
                  code: 'internal_error',
                  message: 'Something went wrong on our side. Try again.',
                },
              },
            }
          : { status: 200, body: ME },
    });
    renderGuarded();
    expect(
      await screen.findByText('Something went wrong on our side. Try again.'),
    ).toBeInTheDocument();
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Protected runs')).toBeInTheDocument();
  });

  it.each([
    ['pending', 'Waiting for approval'],
    ['rejected', 'Account not approved'],
  ] as const)(
    'shows a %s user the approval screen instead of the children',
    async (approval, heading) => {
      mockFetch({
        'GET /api/v1/me': () => ({ status: 200, body: { ...ME, approval } }),
      });
      renderGuarded();
      expect(
        await screen.findByRole('heading', { name: heading }),
      ).toBeInTheDocument();
      expect(screen.getByText('maya@acme.dev')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Log out' })).toBeInTheDocument();
      expect(screen.queryByText('Protected runs')).not.toBeInTheDocument();
    },
  );

  describe('a suspended user (403 account_suspended)', () => {
    const suspended = () =>
      mockFetch({
        'GET /api/v1/me': () => ({
          status: 403,
          body: {
            error: {
              code: 'account_suspended',
              message: 'This account is suspended. Contact support.',
            },
          },
        }),
      });

    it('is sent to /login by default', async () => {
      suspended();
      const { router } = renderGuarded();
      await screen.findByText('Log in page from /runs?status=active');
      expect(router.state.location.pathname).toBe('/login');
    });

    it('gets the children with allowSuspended, which show the message', async () => {
      suspended();
      const { router } = renderGuarded('/runs', true);
      expect(await screen.findByText('Protected runs')).toBeInTheDocument();
      expect(router.state.location.pathname).toBe('/runs');
    });
  });
});
