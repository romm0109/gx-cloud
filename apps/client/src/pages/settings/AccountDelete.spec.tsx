import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { SignUpPage } from '../auth/AuthPages';
import { mockFetch } from '../../test/render';
import { AccountSection } from './Sections';

const ME = {
  id: 'usr_0192f0000000700000000000000000aa',
  email: 'maya@acme.dev',
  emailVerified: true,
  approval: 'approved',
  timezone: null,
  createdAt: '2026-11-01T00:00:00.000Z',
};
const SUMMARY = { runCount: 7, liveRunCount: 0 };

function setup() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      { path: '/settings', element: <AccountSection keyCount={2} /> },
      { path: '/signup', element: <SignUpPage /> },
    ],
    { initialEntries: ['/settings'] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router, queryClient };
}

const typeEmail = async (value: string) => {
  const input = await screen.findByLabelText(/to confirm/);
  fireEvent.change(input, { target: { value } });
};

describe('AccountSection: delete account', () => {
  it('sends the typed email, then shows the sign-up page with a message', async () => {
    const fetch = mockFetch({
      'GET /api/v1/me': () => ({ status: 200, body: ME }),
      'GET /api/v1/account/summary': () => ({ status: 200, body: SUMMARY }),
      'DELETE /api/v1/account': () => ({ status: 204 }),
    });
    const { router } = setup();
    await screen.findByText(/Type/);
    await screen.findByText('maya@acme.dev', { selector: '.mono' });
    const button = screen.getByRole('button', { name: 'Delete account' });
    expect(button).toBeDisabled();

    await typeEmail('Maya@Acme.dev');
    expect(button).toBeEnabled();
    fireEvent.click(button);

    expect(
      await screen.findByText('Your account and all its data were deleted.'),
    ).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/signup');
    const call = fetch.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'DELETE',
    )!;
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
      confirmEmail: 'Maya@Acme.dev',
    });
  });

  it('shows the server’s error', async () => {
    mockFetch({
      'GET /api/v1/me': () => ({ status: 200, body: ME }),
      'DELETE /api/v1/account': () => ({
        status: 400,
        body: {
          error: {
            code: 'confirmation_mismatch',
            message: 'Type your account email exactly to confirm.',
          },
        },
      }),
    });
    const { router } = setup();
    await screen.findByText('maya@acme.dev', { selector: '.mono' });
    await typeEmail('maya@acme.dev');
    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Type your account email exactly to confirm.',
    );
    expect(router.state.location.pathname).toBe('/settings');
  });
});

describe('AccountSection: what deleting removes', () => {
  const withSummary = (summary: () => { status: number; body: unknown }) =>
    mockFetch({
      'GET /api/v1/me': () => ({ status: 200, body: ME }),
      'GET /api/v1/account/summary': summary,
    });

  it('counts the real runs', async () => {
    withSummary(() => ({ status: 200, body: SUMMARY }));
    setup();
    expect(
      await screen.findByText('7 runs, their transcripts and decisions'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/still working/)).not.toBeInTheDocument();
  });

  it('says one run, and that the working runs are cancelled first', async () => {
    withSummary(() => ({
      status: 200,
      body: { runCount: 1, liveRunCount: 1 },
    }));
    setup();
    expect(
      await screen.findByText('1 run, its transcript and decisions'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        '1 run is still working. Deleting your account cancels it first.',
      ),
    ).toBeInTheDocument();
  });

  it('gives no number while counting or when counting fails', async () => {
    withSummary(() => ({
      status: 500,
      body: { error: { code: 'internal', message: 'Something went wrong.' } },
    }));
    const { queryClient } = setup();
    expect(
      screen.getByText('All your runs, their transcripts and decisions'),
    ).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(queryClient.getQueryState(['account', 'summary'])?.status).toBe(
        'error',
      ),
    );
    expect(
      screen.getByText('All your runs, their transcripts and decisions'),
    ).toBeInTheDocument();
  });

  it('keeps the button off until the account email is known', async () => {
    mockFetch({
      'GET /api/v1/me': () => ({
        status: 500,
        body: { error: { code: 'internal', message: 'x' } },
      }),
      'GET /api/v1/account/summary': () => ({ status: 200, body: SUMMARY }),
    });
    setup();
    expect(screen.getByText('…', { selector: '.mono' })).toBeInTheDocument();
    await typeEmail('morgan@acme.dev');
    expect(
      screen.getByRole('button', { name: 'Delete account' }),
    ).toBeDisabled();
  });
});
