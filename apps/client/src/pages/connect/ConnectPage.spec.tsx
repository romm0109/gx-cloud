import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { mockFetch, renderWithProviders } from '../../test/render';
import {
  ConnectExpiredPage,
  ConnectPage,
  connectNavigation,
} from './ConnectPage';

const DETAILS = {
  clientName: 'Claude',
  clientUri: null,
  redirectHost: 'claude.ai',
  scopes: ['mcp'],
  email: 'ana@example.com',
};

const renderConnect = () =>
  renderWithProviders(<ConnectPage />, {
    route: '/connect/abc',
    path: '/connect/:uid',
  });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ConnectPage', () => {
  it('shows the app asking to connect', async () => {
    mockFetch({
      'GET /oidc/interaction/abc/details': () => ({
        status: 200,
        body: DETAILS,
      }),
    });
    renderConnect();

    expect(
      await screen.findByRole('heading', { name: 'Connect Claude to gx?' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Claude wants to use gx Cloud as ana@example\.com/),
    ).toHaveTextContent(
      'Claude wants to use gx Cloud as ana@example.com: start and continue runs, check their status and answer questions. It can do everything an API key can.',
    );
    expect(
      screen.getByText("You'll be sent back to claude.ai."),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow' })).toHaveClass(
      'btn',
      'btn-primary',
    );
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  });

  it.each([
    ['Allow', 'confirm', 'https://api.example/oidc/auth/abc?ok'],
    ['Cancel', 'abort', 'https://api.example/oidc/auth/abc?denied'],
  ])(
    '%s POSTs /%s with credentials and navigates to redirectTo',
    async (button, decision, redirectTo) => {
      const go = vi.spyOn(connectNavigation, 'go').mockImplementation(() => {});
      const fetchMock = mockFetch({
        'GET /oidc/interaction/abc/details': () => ({
          status: 200,
          body: DETAILS,
        }),
        [`POST /oidc/interaction/abc/${decision}`]: () => ({
          status: 200,
          body: { redirectTo },
        }),
      });
      renderConnect();
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: button }));

      await waitFor(() => expect(go).toHaveBeenCalledWith(redirectTo));
      const post = fetchMock.mock.calls.find(
        ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
      )!;
      expect(post[0]).toBe(`/oidc/interaction/abc/${decision}`);
      expect((post[1] as RequestInit).credentials).toBe('include');
      expect(screen.getByRole('button', { name: 'Allow' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    },
  );

  it('shows the expired message for interaction_expired', async () => {
    mockFetch({
      'GET /oidc/interaction/abc/details': () => ({
        status: 404,
        body: {
          error: {
            code: 'interaction_expired',
            message:
              'This connection request expired. Start again from your app.',
          },
        },
      }),
    });
    renderConnect();

    expect(
      await screen.findByText(
        'This connection request expired. Start again from your app.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'This link expired' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('shows the suspended message with no buttons', async () => {
    mockFetch({
      'GET /oidc/interaction/abc/details': () => ({
        status: 403,
        body: {
          error: {
            code: 'account_suspended',
            message: 'Your account is suspended. Contact support.',
          },
        },
      }),
    });
    renderConnect();

    expect(
      await screen.findByText('Your account is suspended. Contact support.'),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Allow' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('shows other errors with Try again, which refetches', async () => {
    let calls = 0;
    mockFetch({
      'GET /oidc/interaction/abc/details': () =>
        ++calls === 1
          ? {
              status: 500,
              body: { error: { code: 'internal', message: 'Server broke.' } },
            }
          : { status: 200, body: DETAILS },
    });
    renderConnect();

    expect(await screen.findByText('Server broke.')).toBeInTheDocument();
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByRole('heading', { name: 'Connect Claude to gx?' }),
    ).toBeInTheDocument();
  });
});

describe('ConnectExpiredPage', () => {
  it('shows the expired text', () => {
    renderWithProviders(<ConnectExpiredPage />, {
      route: '/connect/expired',
      path: '/connect/expired',
    });
    expect(
      screen.getByText(
        'This connection request expired. Start again from your app.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
