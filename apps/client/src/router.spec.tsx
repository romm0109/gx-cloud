import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { mockFetch } from './test/render';
import { router } from './router';

const ME = {
  id: 'usr_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b',
  email: 'maya@acme.dev',
  emailVerified: true,
  approval: 'approved',
  timezone: null,
  createdAt: '2026-11-19T12:00:00.000Z',
};

const ONBOARDING = {
  github: {
    connected: false,
    login: null,
    revoked: false,
    repos: [],
    repoCount: 0,
  },
  apiKeys: { count: 0 },
  agentConnected: false,
  claudeAccess: null,
};

function renderAt(path: string) {
  const memory = createMemoryRouter(router.routes, { initialEntries: [path] });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RouterProvider router={memory} />
    </QueryClientProvider>,
  );
  return memory;
}

const UNAUTHORIZED = () => ({
  status: 401,
  body: { error: { code: 'unauthorized', message: 'Not logged in.' } },
});

describe('router', () => {
  it('renders the sign-up email page at /signup/email', async () => {
    mockFetch({ 'GET /api/v1/me': UNAUTHORIZED });
    renderAt('/signup/email');
    expect(
      await screen.findByRole('heading', { name: 'One more step' }),
    ).toBeInTheDocument();
  });

  it('carries a provider error from /connect/<uid> to the login page', async () => {
    mockFetch({ 'GET /api/v1/me': UNAUTHORIZED });
    const memory = renderAt(
      '/connect/abc?auth_error=cancelled&provider=github',
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'GitHub sign-in was cancelled.',
    );
    expect(memory.state.location.pathname).toBe('/login');
  });

  it.each(['/', '/home'])(
    'sends a logged-out visitor at %s to log in, with a link to sign up',
    async (path) => {
      mockFetch({ 'GET /api/v1/me': UNAUTHORIZED });
      const memory = renderAt(path);
      await waitFor(() =>
        expect(memory.state.location.pathname).toBe('/login'),
      );
      expect(
        await screen.findByRole('link', { name: 'Create an account' }),
      ).toHaveAttribute('href', '/signup');
    },
  );

  it.each([
    [false, '/onboarding'],
    [true, '/runs'],
  ])(
    'sends a logged-in user at /, with done: %s, to %s',
    async (done, target) => {
      mockFetch({
        'GET /api/v1/me': () => ({ status: 200, body: ME }),
        'GET /api/v1/onboarding': () => ({
          status: 200,
          body: { ...ONBOARDING, done },
        }),
        'GET /api/v1/runs': () => ({
          status: 200,
          body: { items: [], nextCursor: null },
        }),
      });
      const memory = renderAt('/');
      await waitFor(() => expect(memory.state.location.pathname).toBe(target));
    },
  );

  it.each(['/tour', '/tour/sample-run'])(
    'answers %s with the not-found page',
    async (path) => {
      mockFetch({ 'GET /api/v1/me': () => ({ status: 200, body: ME }) });
      const memory = createMemoryRouter(router.routes, {
        initialEntries: [path],
      });
      render(
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <RouterProvider router={memory} />
        </QueryClientProvider>,
      );
      expect(await screen.findByText('Page not found')).toBeInTheDocument();
    },
  );

  it('renders /onboarding full screen, outside the app shell', async () => {
    mockFetch({
      'GET /api/v1/me': () => ({ status: 200, body: ME }),
      'GET /api/v1/onboarding': () => ({
        status: 200,
        body: {
          github: {
            connected: false,
            login: null,
            revoked: false,
            repos: [],
            repoCount: 0,
          },
          apiKeys: { count: 0 },
          agentConnected: false,
          claudeAccess: null,
          done: false,
        },
      }),
      'GET /api/v1/credentials': () => ({
        status: 200,
        body: {
          anthropic: null,
          openai: null,
          defaultAccessMode: { claude: 'subscription', codex: 'subscription' },
        },
      }),
    });
    const memory = createMemoryRouter(router.routes, {
      initialEntries: ['/onboarding'],
    });
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <RouterProvider router={memory} />
      </QueryClientProvider>,
    );
    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: 'Two steps to your first run.',
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log out' })).toBeInTheDocument();
    expect(
      screen.queryByRole('navigation', { name: 'Main' }),
    ).not.toBeInTheDocument();
  });
});
