import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { mockFetch } from '../../test/render';
import { SignInMethodsSection } from './Sections';

const ME = {
  id: 'usr_0192f0000000700000000000000000aa',
  email: 'maya@acme.dev',
  emailVerified: true,
  approval: 'approved',
  timezone: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  hasPassword: true,
  google: null,
};

function setup() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter(
    [{ path: '/settings', element: <SignInMethodsSection /> }],
    { initialEntries: ['/settings'] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

async function fillAndSave(current: string, next: string) {
  fireEvent.click(
    await screen.findByRole('button', { name: 'Change password' }),
  );
  fireEvent.change(screen.getByLabelText('Current password'), {
    target: { value: current },
  });
  fireEvent.change(screen.getByLabelText('New password'), {
    target: { value: next },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save password' }));
}

describe('SignInMethodsSection: change password', () => {
  it('sends both passwords and confirms the change', async () => {
    const fetch = mockFetch({
      'GET /api/v1/me': () => ({ status: 200, body: ME }),
      'POST /api/v1/auth/change-password': () => ({ status: 204 }),
    });
    setup();
    await fillAndSave('old password 123', 'a brand new password');

    expect(
      await screen.findByText('Changed. Other devices were logged out.'),
    ).toBeInTheDocument();
    const call = fetch.mock.calls.find(([input]) =>
      String(input).includes('/change-password'),
    )!;
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
      currentPassword: 'old password 123',
      newPassword: 'a brand new password',
    });
  });

  it('refuses a new password under 12 characters without calling the server', async () => {
    const fetch = mockFetch({
      'GET /api/v1/me': () => ({ status: 200, body: ME }),
    });
    setup();
    await fillAndSave('old password 123', 'short pw');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Use at least 12 characters for the new password.',
    );
    expect(
      fetch.mock.calls.some(([input]) =>
        String(input).includes('/change-password'),
      ),
    ).toBe(false);
  });

  it('shows the server’s error for a wrong current password', async () => {
    mockFetch({
      'GET /api/v1/me': () => ({ status: 200, body: ME }),
      'POST /api/v1/auth/change-password': () => ({
        status: 400,
        body: {
          error: {
            code: 'wrong_password',
            message: "That isn't your current password.",
          },
        },
      }),
    });
    setup();
    await fillAndSave('wrong password 1', 'a brand new password');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "That isn't your current password.",
    );
    expect(screen.getByLabelText('Current password')).toBeInTheDocument();
  });
});
