import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { mockFetch } from '../../test/render';
import {
  LogInPage,
  ResetNewPage,
  ResetRequestPage,
  ResetSentPage,
} from './AuthPages';

function renderAt(entry: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      { path: '/login', element: <LogInPage /> },
      { path: '/reset', element: <ResetRequestPage /> },
      { path: '/reset/sent', element: <ResetSentPage /> },
      { path: '/reset/new', element: <ResetNewPage /> },
    ],
    { initialEntries: [entry] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router };
}

const PASSWORD = 'a brand new password 42';

async function fillPasswords(p1: string, p2 = p1) {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('New password'), p1);
  await user.type(screen.getByLabelText('Confirm password'), p2);
  await user.click(screen.getByRole('button', { name: 'Save password' }));
}

describe('ResetRequestPage', () => {
  it('posts the email and shows "Reset link sent"', async () => {
    const fetchMock = mockFetch({
      'POST /api/v1/auth/reset-request': () => ({
        status: 200,
        body: { ok: true },
      }),
    });
    const { router } = renderAt('/reset');
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Email'), 'maya@acme.dev');
    await user.click(screen.getByRole('button', { name: 'Send reset link' }));

    expect(
      await screen.findByRole('heading', { name: 'Reset link sent' }),
    ).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/reset/sent');
    expect(screen.getByText('maya@acme.dev')).toBeInTheDocument();
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v1/auth/reset-request');
    expect(
      JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)),
    ).toEqual({ email: 'maya@acme.dev' });
    expect(screen.queryByText('Open the reset link')).not.toBeInTheDocument();
  });
});

describe('ResetNewPage', () => {
  it('posts the token and password, then shows the notice on Log in', async () => {
    const fetchMock = mockFetch({
      'POST /api/v1/auth/reset': () => ({ status: 204 }),
    });
    const { router } = renderAt('/reset/new?token=t1');
    await fillPasswords(PASSWORD);

    expect(
      await screen.findByText('Password saved. Log in with your new password.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(
      'Password saved. Log in with your new password.',
    );
    expect(router.state.location.pathname).toBe('/login');
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v1/auth/reset');
    expect(
      JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)),
    ).toEqual({
      token: 't1',
      password: PASSWORD,
    });
  });

  it('shows the message and a "Request a new link" link for reset_link_invalid', async () => {
    const message =
      'This reset link expired or was already used. Request a new one.';
    mockFetch({
      'POST /api/v1/auth/reset': () => ({
        status: 400,
        body: { error: { code: 'reset_link_invalid', message } },
      }),
    });
    renderAt('/reset/new?token=t1');
    await fillPasswords(PASSWORD);

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Request a new link' }),
    ).toHaveAttribute('href', '/reset');
  });

  it('does not post when the passwords do not match', async () => {
    const fetchMock = mockFetch({
      'POST /api/v1/auth/reset': () => ({ status: 204 }),
    });
    renderAt('/reset/new?token=t1');
    await fillPasswords(PASSWORD, `${PASSWORD}x`);

    expect(
      await screen.findByText("The passwords don't match."),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('says the link does not work without a token', () => {
    mockFetch({});
    renderAt('/reset/new');
    expect(
      screen.getByRole('heading', { name: "This link doesn't work" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Open the reset link from your email, or request a new one.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Request a new link' }),
    ).toHaveAttribute('href', '/reset');
  });
});
