import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OnboardingLayout } from '../pages/OnboardingLayout';
import { mockFetch, renderWithProviders } from '../test/render';
import { AppShell } from './AppShell';

const ME = {
  id: 'usr_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b',
  email: 'maya@acme.dev',
  emailVerified: false,
  approval: 'approved',
  timezone: null,
  createdAt: '2026-11-19T12:00:00.000Z',
};

const TEXT = 'Verify your email before starting a run.';

afterEach(() => {
  focusManager.setFocused(undefined);
  vi.unstubAllGlobals();
});

describe('VerifyEmailBanner', () => {
  it.each([
    ['the app shell', <AppShell />],
    ['onboarding', <OnboardingLayout>child</OnboardingLayout>],
  ])('tells an unverified user in %s and sends the email again', async (_, ui) => {
    const fetchMock = mockFetch({
      'GET /api/v1/me': () => ({ status: 200, body: ME }),
      'POST /api/v1/auth/resend-verification': () => ({
        status: 200,
        body: { ok: true },
      }),
    });
    renderWithProviders(ui);
    expect(await screen.findByText(TEXT)).toBeInTheDocument();
    expect(screen.getByText('We sent a link to maya@acme.dev.')).toBeInTheDocument();

    const button = screen.getByRole('button', { name: 'Resend email' });
    await userEvent.setup().click(button);
    expect(await screen.findByText(/^Sent again\./)).toBeInTheDocument();
    expect(button).toBeDisabled();
    const call = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith('/auth/resend-verification'),
    );
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ email: ME.email });
  });

  it('shows why the email could not be sent', async () => {
    mockFetch({
      'GET /api/v1/me': () => ({ status: 200, body: ME }),
      'POST /api/v1/auth/resend-verification': () => ({
        status: 429,
        body: { error: { code: 'rate_limited', message: 'Too many attempts.' } },
      }),
    });
    renderWithProviders(<AppShell />);
    await userEvent
      .setup()
      .click(await screen.findByRole('button', { name: 'Resend email' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many attempts.');
  });

  it('goes away when the user comes back from verifying in another tab', async () => {
    let emailVerified = false;
    mockFetch({
      'GET /api/v1/me': () => ({ status: 200, body: { ...ME, emailVerified } }),
    });
    renderWithProviders(<AppShell />);
    await screen.findByText(TEXT);
    emailVerified = true;
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(screen.queryByText(TEXT)).not.toBeInTheDocument());
  });

  it('is not there for a verified user', async () => {
    mockFetch({
      'GET /api/v1/me': () => ({ status: 200, body: { ...ME, emailVerified: true } }),
    });
    renderWithProviders(<AppShell />);
    await screen.findByRole('link', { name: 'Account: maya@acme.dev' });
    expect(screen.queryByText(TEXT)).not.toBeInTheDocument();
  });
});
