import { screen, waitFor } from '@testing-library/react';
import { mockFetch, renderWithProviders } from '../../test/render';
import { ProviderButtons } from './AuthPages';

describe('ProviderButtons', () => {
  it.each(['login', 'signup'] as const)('links both providers for %s', (intent) => {
    mockFetch({
      'GET /api/v1/auth/methods': () => ({
        status: 200,
        body: { google: true, github: true },
      }),
    });
    renderWithProviders(<ProviderButtons intent={intent} />);
    expect(
      screen.getByRole('link', { name: 'Continue with Google' }),
    ).toHaveAttribute('href', `/api/v1/auth/google/start?intent=${intent}`);
    expect(
      screen.getByRole('link', { name: 'Continue with GitHub' }),
    ).toHaveAttribute('href', `/api/v1/auth/github/start?intent=${intent}`);
  });

  it('url-encodes next and omits it for /home', () => {
    mockFetch({});
    const { unmount } = renderWithProviders(
      <ProviderButtons intent="login" next="/connect/abc" />,
    );
    expect(
      screen.getByRole('link', { name: 'Continue with GitHub' }),
    ).toHaveAttribute(
      'href',
      '/api/v1/auth/github/start?intent=login&next=%2Fconnect%2Fabc',
    );
    unmount();
    renderWithProviders(<ProviderButtons intent="login" next="/home" />);
    expect(
      screen.getByRole('link', { name: 'Continue with GitHub' }),
    ).toHaveAttribute('href', '/api/v1/auth/github/start?intent=login');
  });

  it('shows Google while the methods are loading', () => {
    globalThis.fetch = (() => new Promise(() => {})) as typeof fetch;
    renderWithProviders(<ProviderButtons intent="login" />);
    expect(
      screen.getByRole('link', { name: 'Continue with Google' }),
    ).toBeInTheDocument();
  });

  it('hides Google when the server says google: false', async () => {
    mockFetch({
      'GET /api/v1/auth/methods': () => ({
        status: 200,
        body: { google: false, github: true },
      }),
    });
    renderWithProviders(<ProviderButtons intent="login" />);
    await waitFor(() =>
      expect(
        screen.queryByRole('link', { name: 'Continue with Google' }),
      ).not.toBeInTheDocument(),
    );
    expect(
      screen.getByRole('link', { name: 'Continue with GitHub' }),
    ).toBeInTheDocument();
  });

  it('links the Terms and Privacy Policy', () => {
    mockFetch({});
    renderWithProviders(<ProviderButtons intent="signup" />);
    expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute(
      'href',
      '/terms',
    );
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute(
      'href',
      '/privacy',
    );
  });
});
