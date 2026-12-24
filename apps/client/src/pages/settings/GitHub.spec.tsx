import type {
  GitHubConnectionDto,
  RepoDto,
} from '@graph-execution-cloud/contracts';
import { GITHUB_ERROR_MESSAGES } from '@graph-execution-cloud/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockFetch, renderWithProviders } from '../../test/render';
import { GitHubSection } from './Sections';
import { GITHUB_TRIAL_MESSAGES } from '../githubTrial';

const CONNECTED: GitHubConnectionDto = {
  connected: true,
  login: 'octo-dev',
  status: 'active',
  scopes: ['repo', 'read:org'],
  missingScopes: [],
  connectedAt: '2026-11-19T12:00:00.000Z',
};

const REPO: RepoDto = {
  id: 'repo_0123456789abcdef0123456789abcdef',
  githubRepoId: 42,
  fullName: 'acme/api',
  isPrivate: true,
  defaultBaseBranch: 'develop',
  allowedHosts: [],
  secrets: [
    { name: 'A', updatedAt: '2026-11-19T12:00:00.000Z' },
    { name: 'B', updatedAt: '2026-11-19T12:00:00.000Z' },
  ],
  setup: null,
  status: 'active',
};

const withConnection = (
  body: () => GitHubConnectionDto,
  repos: RepoDto[] = [REPO],
) =>
  mockFetch({
    'GET /api/v1/github/connection': () => ({ status: 200, body: body() }),
    'DELETE /api/v1/github/connection': () => ({ status: 204 }),
    'GET /api/v1/repos': () => ({ status: 200, body: { items: repos } }),
  });

describe('GitHubSection', () => {
  it('not connected: shows Connect GitHub and hides the repo list', async () => {
    withConnection(() => ({ connected: false }));
    renderWithProviders(<GitHubSection />);
    const link = await screen.findByRole('link', { name: 'Connect GitHub' });
    expect(link).toHaveAttribute(
      'href',
      '/api/v1/github/connect?returnTo=settings',
    );
    expect(
      screen.getByText(/We push only to each run's own branch/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(
      screen.getByText(/an organization owner must approve gx Cloud on GitHub/),
    ).toBeInTheDocument();
  });

  it('connected: shows the login and the repo list, and disconnects after confirming', async () => {
    let gh: GitHubConnectionDto = CONNECTED;
    const fetchMock = withConnection(() => gh);
    const user = userEvent.setup();
    renderWithProviders(<GitHubSection />);

    expect(await screen.findByText('octo-dev')).toBeInTheDocument();
    expect(screen.getByText(/Connected as/)).toBeInTheDocument();
    expect(
      await screen.findByRole('list', { name: 'Your repos' }),
    ).toBeInTheDocument();
    expect(screen.getByText('acme/api')).toBeInTheDocument();
    expect(screen.getByText(/2 secrets · 0 hosts/)).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Configure acme/api' }),
    ).toHaveAttribute('href', '/settings/repos/acme/api');

    await user.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(
      screen.getByText(/Runs can't use your repos until you reconnect/),
    ).toBeInTheDocument();
    gh = { connected: false };
    await user.click(screen.getByRole('button', { name: 'Disconnect GitHub' }));

    expect(
      await screen.findByRole('link', { name: 'Connect GitHub' }),
    ).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE'),
    ).toBe(true);
  });

  it('Disconnect refused with 409 last_sign_in_method shows the server message', async () => {
    const user = userEvent.setup();
    mockFetch({
      'GET /api/v1/github/connection': () => ({ status: 200, body: CONNECTED }),
      'GET /api/v1/repos': () => ({ status: 200, body: { items: [] } }),
      'DELETE /api/v1/github/connection': () => ({
        status: 409,
        body: {
          error: {
            code: 'last_sign_in_method',
            message: "Set a password first, or you won't be able to log in.",
          },
        },
      }),
    });
    renderWithProviders(<GitHubSection />);
    await user.click(await screen.findByRole('button', { name: 'Disconnect' }));
    await user.click(screen.getByRole('button', { name: 'Disconnect GitHub' }));
    expect(await screen.findByText(/Set a password first/)).toBeInTheDocument();
  });

  it('revoked: shows the error with Reconnect', async () => {
    withConnection(() => ({ ...CONNECTED, status: 'revoked' }));
    renderWithProviders(<GitHubSection />);
    const alert = (
      await screen.findByText('GitHub access was revoked.')
    ).closest('[role="alert"]') as HTMLElement;
    expect(
      within(alert).getByRole('link', { name: 'Reconnect' }),
    ).toHaveAttribute('href', '/api/v1/github/connect?returnTo=settings');
  });

  it('missing scopes: asks to reconnect', async () => {
    withConnection(() => ({
      ...CONNECTED,
      scopes: ['repo'],
      missingScopes: ['read:org'],
    }));
    renderWithProviders(<GitHubSection />);
    expect(
      await screen.findByText(/read:org.*Reconnect to grant it/),
    ).toBeInTheDocument();
  });

  it('a connection made before the workflow scope asks to reconnect for it', async () => {
    withConnection(() => ({
      ...CONNECTED,
      scopes: ['repo', 'read:org'],
      missingScopes: ['workflow'],
    }));
    renderWithProviders(<GitHubSection />);
    expect(
      await screen.findByText(/workflow.*Reconnect to grant it/),
    ).toBeInTheDocument();
  });

  it('shows a github_error from the callback once and removes it from the URL', async () => {
    withConnection(() => ({ connected: false }));
    const { router } = renderWithProviders(<GitHubSection />, {
      route: '/?github_error=already_linked',
    });
    expect(
      await screen.findByText(GITHUB_ERROR_MESSAGES.already_linked),
    ).toBeInTheDocument();
    await waitFor(() => expect(router.state.location.search).toBe(''));
    expect(
      screen.getByText(GITHUB_ERROR_MESSAGES.already_linked),
    ).toBeInTheDocument();
  });

  it.each(['granted', 'already_claimed'] as const)(
    'shows github_trial=%s once and removes it from the URL',
    async (code) => {
      withConnection(() => CONNECTED);
      const { router } = renderWithProviders(<GitHubSection />, {
        route: `/?github_trial=${code}`,
      });
      const note = () =>
        screen
          .queryAllByRole('status')
          .find((e) => e.textContent === GITHUB_TRIAL_MESSAGES[code]);
      await waitFor(() => expect(note()).toBeDefined());
      await waitFor(() => expect(router.state.location.search).toBe(''));
      expect(note()).toBeDefined();
      if (code === 'already_claimed') {
        expect(
          screen.getByRole('link', { name: 'graphexecution@gmail.com' }),
        ).toHaveAttribute('href', 'mailto:graphexecution@gmail.com');
      }
    },
  );

  it('connected with no repos: shows the empty note and a Choose repos button', async () => {
    withConnection(() => CONNECTED, []);
    renderWithProviders(<GitHubSection />);
    expect(
      await screen.findByText(
        'No repos chosen yet. Choose the repos runs may use.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Choose repos' }),
    ).toBeInTheDocument();
  });

  it('Choose repos: selects a repo, and asks before unselecting', async () => {
    let selected = false;
    const fetchMock = mockFetch({
      'GET /api/v1/github/connection': () => ({ status: 200, body: CONNECTED }),
      'GET /api/v1/repos': () => ({
        status: 200,
        body: { items: selected ? [REPO] : [] },
      }),
      'GET /api/v1/github/repos': () => ({
        status: 200,
        body: {
          items: [
            {
              githubRepoId: 42,
              fullName: 'acme/api',
              isPrivate: true,
              canPush: true,
              selected,
            },
            {
              githubRepoId: 43,
              fullName: 'acme/docs',
              isPrivate: false,
              canPush: false,
              selected: false,
            },
          ],
        },
      }),
      'POST /api/v1/repos': () => {
        selected = true;
        return { status: 201, body: REPO };
      },
      [`DELETE /api/v1/repos/${REPO.id}`]: () => {
        selected = false;
        return { status: 204 };
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<GitHubSection />);
    await user.click(
      await screen.findByRole('button', { name: 'Choose repos' }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Choose repos' });
    expect(
      await within(dialog).findByText('Runs need your write access'),
    ).toBeInTheDocument();

    await user.type(within(dialog).getByLabelText('Search repos'), 'docs');
    expect(within(dialog).queryByLabelText('acme/api')).not.toBeInTheDocument();
    await user.clear(within(dialog).getByLabelText('Search repos'));

    await user.click(within(dialog).getByLabelText('acme/api'));
    await waitFor(() =>
      expect(within(dialog).getByLabelText('acme/api')).toBeChecked(),
    );

    await user.click(within(dialog).getByLabelText('acme/api'));
    expect(
      within(dialog).getByText(
        'Unselecting deletes its secrets and saved setup.',
      ),
    ).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE'),
    ).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Unselect' }));
    await waitFor(() =>
      expect(within(dialog).getByLabelText('acme/api')).not.toBeChecked(),
    );
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          init?.method === 'DELETE' && String(url).endsWith(REPO.id),
      ),
    ).toBe(true);
  });
});
