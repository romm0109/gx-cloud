import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach } from 'vitest';
import { mockFetch, renderWithProviders } from '../../test/render';
import { SignInMethodsSection } from './Sections';

afterEach(() => vi.unstubAllGlobals());

const ME = {
  id: 'usr_0192f0000000700000000000000000aa',
  email: 'maya@acme.dev',
  emailVerified: true,
  approval: 'approved',
  timezone: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  hasPassword: true,
  google: null as { email: string } | null,
};

type Opts = {
  me?: Partial<typeof ME>;
  google?: boolean;
  github?: unknown;
  extra?: Parameters<typeof mockFetch>[0];
};

function setup(o: Opts = {}, route = '/settings') {
  const fetch = mockFetch({
    'GET /api/v1/me': () => ({ status: 200, body: { ...ME, ...o.me } }),
    'GET /api/v1/auth/methods': () => ({
      status: 200,
      body: { google: o.google ?? true, github: true },
    }),
    'GET /api/v1/github/connection': () => ({
      status: 200,
      body: o.github ?? { connected: false },
    }),
    ...o.extra,
  });
  const result = renderWithProviders(<SignInMethodsSection />, {
    route,
    path: '/settings',
  });
  return { fetch, ...result };
}

describe('SignInMethodsSection', () => {
  it('password row with a password shows the change form', async () => {
    setup();
    expect(
      await screen.findByRole('button', { name: 'Change password' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('No password yet.')).not.toBeInTheDocument();
  });

  it('without a password, Set a password sends the reset request and confirms', async () => {
    const user = userEvent.setup();
    const { fetch } = setup({
      me: { hasPassword: false },
      extra: {
        'POST /api/v1/auth/reset-request': () => ({ status: 202, body: {} }),
      },
    });
    expect(await screen.findByText('No password yet.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Set a password' }));
    expect(
      await screen.findByText('We emailed you a link to set your password.'),
    ).toBeInTheDocument();
    const call = fetch.mock.calls.find(([i]) =>
      String(i).includes('/reset-request'),
    )!;
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
      email: 'maya@acme.dev',
    });
    expect(
      screen.queryByRole('button', { name: 'Change password' }),
    ).not.toBeInTheDocument();
  });

  it('Google not linked: Link Google points at the link start URL', async () => {
    setup();
    expect(
      await screen.findByRole('link', { name: 'Link Google' }),
    ).toHaveAttribute('href', '/api/v1/auth/google/start?intent=link');
  });

  it('Google hidden when the server has it off', async () => {
    setup({ google: false });
    await screen.findByText('Not connected');
    await waitFor(() =>
      expect(screen.queryByText('Google')).not.toBeInTheDocument(),
    );
    expect(
      screen.queryByRole('link', { name: 'Link Google' }),
    ).not.toBeInTheDocument();
  });

  it('Google linked: shows the email, and a 409 on Unlink shows the server message', async () => {
    const user = userEvent.setup();
    setup({
      me: { google: { email: 'maya@gmail.com' } },
      extra: {
        'DELETE /api/v1/auth/identities/google': () => ({
          status: 409,
          body: {
            error: {
              code: 'last_sign_in_method',
              message:
                "Set a password or connect GitHub first, or you won't be able to log in.",
            },
          },
        }),
      },
    });
    expect(
      await screen.findByText('Linked as maya@gmail.com'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Set a password or connect GitHub first, or you won't be able to log in.",
    );
  });

  it('GitHub connected shows the login and a link to #github', async () => {
    setup({
      github: {
        connected: true,
        login: 'octo-dev',
        status: 'active',
        scopes: [],
        missingScopes: [],
        connectedAt: '2026-11-19T12:00:00.000Z',
      },
    });
    expect(await screen.findByText('Connected as @octo-dev')).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Manage in the GitHub section' }),
    ).toHaveAttribute('href', '#github');
  });

  it('GitHub not connected', async () => {
    setup();
    expect(await screen.findByText('Not connected')).toBeInTheDocument();
  });

  it('?auth_linked=google shows a message once and cleans the URL', async () => {
    const { router } = setup({}, '/settings?auth_linked=google');
    expect(await screen.findByText('Google linked.')).toBeInTheDocument();
    expect(router.state.location.search).toBe('');
  });

  it('?auth_error shows the provider message', async () => {
    const { router } = setup(
      {},
      '/settings?auth_error=google_linked_elsewhere&provider=google',
    );
    expect(
      await screen.findByText(
        'That Google account is already linked to another gx account.',
      ),
    ).toBeInTheDocument();
    expect(router.state.location.search).toBe('');
  });
});
