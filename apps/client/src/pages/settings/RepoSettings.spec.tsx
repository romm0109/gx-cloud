import type { RepoDto } from '@graph-execution-cloud/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockFetch, renderWithProviders } from '../../test/render';
import { RepoSettingsPage } from './RepoSettings';

const REPO_ID = 'repo_0123456789abcdef0123456789abcdef';

const REPO: RepoDto = {
  id: REPO_ID,
  githubRepoId: 42,
  fullName: 'acme/api',
  isPrivate: true,
  defaultBaseBranch: null,
  allowedHosts: ['npm.acme.dev'],
  secrets: [
    { name: 'DATABASE_URL', updatedAt: '2026-11-18T10:00:00.000Z' },
    { name: 'REDIS_URL', updatedAt: '2026-11-18T10:00:00.000Z' },
  ],
  setup: {
    spec: {
      runtime: {},
      install: ['pnpm install --frozen-lockfile'],
      build: ['pnpm build'],
      lint: [],
      test: ['pnpm test'],
      env: {},
      secrets: [],
    },
    lastSucceededAt: '2026-11-09T10:00:00.000Z',
  },
  status: 'active',
};

const render = () =>
  renderWithProviders(<RepoSettingsPage />, {
    route: '/settings/repos/acme/api',
    path: '/settings/repos/:owner/:repo',
  });

describe('RepoSettingsPage', () => {
  it('lists secret names without values and shows the saved setup', async () => {
    mockFetch({
      'GET /api/v1/repos/by-name/acme/api': () => ({ status: 200, body: REPO }),
    });
    render();
    const section = (
      await screen.findByRole('heading', { name: 'Secrets for tests' })
    ).closest('section')!;
    expect(within(section).getByText('DATABASE_URL')).toBeInTheDocument();
    expect(within(section).getByText('REDIS_URL')).toBeInTheDocument();
    expect(within(section).getAllByText('Set · hidden')).toHaveLength(2);
    expect(section).toHaveTextContent(
      'Coding agents can read them during a run too, so use test or development values, not production credentials.',
    );

    const setup = screen
      .getByRole('heading', { name: 'Saved setup' })
      .closest('section')!;
    const lines = within(setup).getByLabelText(
      'Saved setup commands',
    ).textContent;
    expect(lines).toContain('pnpm install --frozen-lockfile');
    expect(lines!.indexOf('pnpm build')).toBeLessThan(
      lines!.indexOf('pnpm test'),
    );
    expect(within(setup).getByText('Last worked 9 Nov')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('default branch')).toHaveValue('');
  });

  it('refuses a lowercase name without calling the API', async () => {
    const fetchMock = mockFetch({
      'GET /api/v1/repos/by-name/acme/api': () => ({ status: 200, body: REPO }),
    });
    const user = userEvent.setup();
    render();
    await user.type(await screen.findByLabelText('Name'), 'stripe');
    await user.type(screen.getByLabelText('Value'), 'sk_test_1');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(
      await screen.findByText(
        'Use capital letters, numbers and underscores, like SENTRY_DSN.',
      ),
    ).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT'),
    ).toBe(false);
  });

  it('adds a secret with PUT and clears the value input', async () => {
    let body: unknown;
    const fetchMock = mockFetch({
      'GET /api/v1/repos/by-name/acme/api': () => ({ status: 200, body: REPO }),
      [`PUT /api/v1/repos/${REPO_ID}/secrets/STRIPE_TEST_KEY`]: (init) => {
        body = JSON.parse(String(init.body));
        return { status: 204 };
      },
    });
    const user = userEvent.setup();
    render();
    await user.type(await screen.findByLabelText('Name'), 'STRIPE_TEST_KEY');
    await user.type(screen.getByLabelText('Value'), 'sk_test_1');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            init?.method === 'PUT' &&
            String(url) === `/api/v1/repos/${REPO_ID}/secrets/STRIPE_TEST_KEY`,
        ),
      ).toBe(true),
    );
    expect(body).toEqual({ value: 'sk_test_1' });
    expect(screen.getByLabelText('Value')).toHaveValue('');
  });

  it('a repo that is not selected shows the empty state', async () => {
    mockFetch({
      'GET /api/v1/repos/by-name/acme/api': () => ({
        status: 404,
        body: {
          error: {
            code: 'repo_not_selected',
            message: "acme/api isn't one of your repos in gx Cloud.",
          },
        },
      }),
    });
    render();
    expect(
      await screen.findByText("This repo isn't connected"),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Choose it in Settings › GitHub.'),
    ).toBeInTheDocument();
  });
});
