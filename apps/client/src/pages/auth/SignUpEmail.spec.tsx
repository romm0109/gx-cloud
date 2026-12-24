import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { mockFetch } from '../../test/render';
import { CheckEmailPage, SignUpEmailPage } from './AuthPages';

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      { path: '/signup/email', element: <SignUpEmailPage /> },
      { path: '/check-email', element: <CheckEmailPage /> },
    ],
    { initialEntries: ['/signup/email'] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

async function submit(email: string) {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('Email'), email);
  await user.click(screen.getByRole('button', { name: 'Continue' }));
}

const err = (status: number, code: string, message: string) => () => ({
  status,
  body: { error: { code, message } },
});

describe('SignUpEmailPage', () => {
  it('shows the heading and text', () => {
    mockFetch({});
    renderPage();
    expect(screen.getByRole('heading', { name: 'One more step' })).toBeInTheDocument();
    expect(
      screen.getByText("GitHub didn't share a verified email. Which email should gx use?"),
    ).toBeInTheDocument();
  });

  it('goes to /check-email on 201', async () => {
    const fetchMock = mockFetch({
      'POST /api/v1/auth/signup/email': () => ({
        status: 201,
        body: { email: 'maya@acme.dev' },
      }),
    });
    const router = renderPage();
    await submit('maya@acme.dev');
    expect(
      await screen.findByRole('heading', { name: 'Check your email' }),
    ).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/check-email');
    expect(
      JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)),
    ).toEqual({ email: 'maya@acme.dev' });
  });

  it('shows the message and a GitHub link on 400 link_invalid', async () => {
    mockFetch({
      'POST /api/v1/auth/signup/email': err(
        400,
        'link_invalid',
        'That sign-in took too long. Try again.',
      ),
    });
    renderPage();
    await submit('maya@acme.dev');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'That sign-in took too long. Try again.',
    );
    expect(
      screen.getByRole('link', { name: 'Continue with GitHub' }),
    ).toHaveAttribute('href', '/api/v1/auth/github/start?intent=signup');
  });

  it('shows the message on 409', async () => {
    mockFetch({
      'POST /api/v1/auth/signup/email': err(
        409,
        'email_taken',
        'That email is already registered.',
      ),
    });
    renderPage();
    await submit('maya@acme.dev');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'That email is already registered.',
    );
    expect(
      screen.queryByRole('link', { name: 'Continue with GitHub' }),
    ).not.toBeInTheDocument();
  });
});
