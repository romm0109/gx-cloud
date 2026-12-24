import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode, type ReactElement } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { mockFetch, renderWithProviders } from '../../test/render';
import { CheckEmailPage, SignUpPage, VerifyEmailPage } from './AuthPages';

/** Renders the auth routes this flow moves between, starting at `route`. */
function renderAuth(route: string, { strict = false } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      { path: '/signup', element: <SignUpPage /> },
      { path: '/check-email', element: <CheckEmailPage /> },
      { path: '/verify', element: <VerifyEmailPage /> },
      { path: '/login', element: <p>Log in page</p> },
    ],
    { initialEntries: [route] },
  );
  let ui: ReactElement = (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
  if (strict) ui = <StrictMode>{ui}</StrictMode>;
  return { ...render(ui), router };
}

/** The calls other than the provider buttons' `GET /auth/methods`. */
const callsOf = (fetchMock: ReturnType<typeof mockFetch>) =>
  fetchMock.mock.calls.filter((c) => c[0] !== '/api/v1/auth/methods');

const bodyOf = (fetchMock: ReturnType<typeof mockFetch>, i = 0) =>
  JSON.parse(String((callsOf(fetchMock)[i]![1] as RequestInit).body));

async function fillAndSubmit(
  email: string,
  password: string,
  { acceptTerms = true } = {},
) {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('Email'), email);
  await user.type(screen.getByLabelText('Password'), password);
  if (acceptTerms) await user.click(screen.getByRole('checkbox'));
  await user.click(screen.getByRole('button', { name: 'Create account' }));
}

describe('SignUpPage', () => {
  it('renders the provider buttons', () => {
    renderAuth('/signup');
    expect(
      screen.getByRole('link', { name: 'Continue with Google' }),
    ).toHaveAttribute('href', '/api/v1/auth/google/start?intent=signup');
    expect(
      screen.getByRole('link', { name: 'Continue with GitHub' }),
    ).toHaveAttribute('href', '/api/v1/auth/github/start?intent=signup');
  });

  it('shows a provider error from the query as an alert', () => {
    renderAuth('/signup?auth_error=cancelled&provider=google');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Google sign-in was cancelled.',
    );
  });

  it('posts the form and moves to Check your email', async () => {
    const fetchMock = mockFetch({
      'POST /api/v1/auth/signup': () => ({
        status: 201,
        body: { email: 'maya@acme.dev' },
      }),
    });
    renderAuth('/signup');
    await fillAndSubmit('maya@acme.dev', 'a long enough password');

    expect(
      await screen.findByRole('heading', { name: 'Check your email' }),
    ).toBeInTheDocument();
    expect(screen.getByText('maya@acme.dev')).toBeInTheDocument();
    expect(callsOf(fetchMock)).toHaveLength(1);
    expect(callsOf(fetchMock)[0]![0]).toBe('/api/v1/auth/signup');
    const body = bodyOf(fetchMock);
    expect(body).toMatchObject({
      email: 'maya@acme.dev',
      password: 'a long enough password',
      acceptedTerms: true,
    });
    expect(typeof body.timezone).toBe('string');
  });

  it('does not post until the terms are accepted, and links to them', async () => {
    const fetchMock = mockFetch({});
    renderAuth('/signup');
    const agree = screen.getByRole('checkbox').closest('label')!;
    expect(within(agree).getByRole('link', { name: 'Terms of Service' })).toHaveAttribute(
      'href',
      '/terms',
    );
    expect(within(agree).getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute(
      'href',
      '/privacy',
    );
    await fillAndSubmit('maya@acme.dev', 'a long enough password', {
      acceptTerms: false,
    });
    expect(
      screen.getByText(
        'Accept the Terms of Service and Privacy Policy to continue.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('checkbox')).toHaveAttribute('aria-invalid', 'true');
    expect(callsOf(fetchMock)).toHaveLength(0);
  });

  it('does not post when the password is too short', async () => {
    const fetchMock = mockFetch({});
    renderAuth('/signup');
    await fillAndSubmit('maya@acme.dev', 'short');
    expect(screen.getByText('Use at least 12 characters.')).toBeInTheDocument();
    expect(callsOf(fetchMock)).toHaveLength(0);
  });

  it('shows the taken message with a Log in link on 409 email_taken', async () => {
    mockFetch({
      'POST /api/v1/auth/signup': () => ({
        status: 409,
        body: {
          error: {
            code: 'email_taken',
            message: 'That email is already registered. Log in instead?',
          },
        },
      }),
    });
    renderWithProviders(<SignUpPage />, { route: '/signup', path: '/signup' });
    await fillAndSubmit('morgan@acme.dev', 'a long enough password');

    expect(
      await screen.findByText(/That email is already registered\./),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Log in instead?' }),
    ).toHaveAttribute('href', '/login');
  });

  it('shows any other error message in a banner', async () => {
    mockFetch({
      'POST /api/v1/auth/signup': () => ({
        status: 429,
        body: {
          error: {
            code: 'rate_limited',
            message: 'Too many attempts. Try again in 60 minutes.',
          },
        },
      }),
    });
    renderWithProviders(<SignUpPage />, { route: '/signup', path: '/signup' });
    await fillAndSubmit('maya@acme.dev', 'a long enough password');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Too many attempts. Try again in 60 minutes.',
    );
  });
});

describe('CheckEmailPage', () => {
  it('resends the email and shows the cooldown', async () => {
    const fetchMock = mockFetch({
      'POST /api/v1/auth/resend-verification': () => ({
        status: 200,
        body: { ok: true },
      }),
    });
    const { router } = renderAuth('/signup');
    await router.navigate('/check-email', {
      state: { email: 'maya@acme.dev' },
    });
    await userEvent
      .setup()
      .click(await screen.findByRole('button', { name: 'Resend email' }));
    expect(
      await screen.findByText(/Sent again\. You can resend in 1:00\./),
    ).toBeInTheDocument();
    expect(bodyOf(fetchMock)).toEqual({ email: 'maya@acme.dev' });
    expect(screen.getByRole('button', { name: 'Resend email' })).toBeDisabled();
  });
});

describe('VerifyEmailPage', () => {
  it('verifies the token once and shows Email verified', async () => {
    const fetchMock = mockFetch({
      'POST /api/v1/auth/verify-email': () => ({
        status: 200,
        body: { email: 'maya@acme.dev', verified: true, approval: 'approved' },
      }),
    });
    renderAuth('/verify?token=abc', { strict: true });

    expect(
      await screen.findByRole('heading', { name: 'Email verified' }),
    ).toBeInTheDocument();
    expect(screen.getByText('maya@acme.dev')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Log in' })).toHaveAttribute(
      'href',
      '/login',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bodyOf(fetchMock)).toEqual({ token: 'abc' });
  });

  it('says the account waits for approval when it is pending', async () => {
    mockFetch({
      'POST /api/v1/auth/verify-email': () => ({
        status: 200,
        body: { email: 'maya@acme.dev', verified: true, approval: 'pending' },
      }),
    });
    renderAuth('/verify?token=abc');
    expect(
      await screen.findByRole('heading', { name: 'Email verified' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/waiting for approval/)).toBeInTheDocument();
  });

  it('drops a full stop a mail client kept after the link', async () => {
    const fetchMock = mockFetch({
      'POST /api/v1/auth/verify-email': () => ({
        status: 200,
        body: { email: 'maya@acme.dev', verified: true, approval: 'approved' },
      }),
    });
    renderAuth('/verify?token=aaa.bbb.ccc.');
    expect(
      await screen.findByRole('heading', { name: 'Email verified' }),
    ).toBeInTheDocument();
    expect(bodyOf(fetchMock)).toEqual({ token: 'aaa.bbb.ccc' });
  });

  it('shows the server message for an expired link and sends a new one', async () => {
    const fetchMock = mockFetch({
      'POST /api/v1/auth/verify-email': () => ({
        status: 400,
        body: {
          error: {
            code: 'link_expired',
            message: 'This verification link expired. Request a new one.',
          },
        },
      }),
      'POST /api/v1/auth/resend-verification': () => ({
        status: 200,
        body: { ok: true },
      }),
    });
    renderAuth('/verify?token=abc');

    expect(
      await screen.findByRole('heading', { name: "This link doesn't work" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('This verification link expired. Request a new one.'),
    ).toBeInTheDocument();

    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Email'), 'maya@acme.dev');
    await user.click(screen.getByRole('button', { name: 'Send a new link' }));
    expect(
      await screen.findByRole('heading', { name: 'Check your email' }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(bodyOf(fetchMock, 1)).toEqual({ email: 'maya@acme.dev' }),
    );
  });

  it('asks for a new link when the token is missing, without calling the API', async () => {
    const fetchMock = mockFetch({});
    renderAuth('/verify');
    expect(
      await screen.findByRole('heading', { name: "This link doesn't work" }),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
