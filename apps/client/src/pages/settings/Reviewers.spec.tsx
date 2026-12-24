import type { RepoDto, ReviewerDto } from '@graph-execution-cloud/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  mockFetch,
  renderWithProviders,
  type MockRoute,
} from '../../test/render';
import { RepoSettingsPage } from './RepoSettings';

const REPO_ID = 'repo_0123456789abcdef0123456789abcdef';
const REPO: RepoDto = {
  id: REPO_ID,
  githubRepoId: 42,
  fullName: 'acme/api',
  isPrivate: true,
  defaultBaseBranch: null,
  allowedHosts: [],
  secrets: [],
  setup: null,
  status: 'active',
};

const builtin = (id: 'code' | 'tester', over: Partial<ReviewerDto> = {}) =>
  ({
    id,
    builtin: true,
    name: id === 'code' ? 'Code review' : 'Live test',
    instructions: '',
    defaultInstructions: `Default ${id} instructions`,
    customized: false,
    enabled: true,
    block: 'block',
    files: [],
    repoFile: id === 'code' ? 'REVIEW.md' : 'TESTING.md',
    createdAt: null,
    ...over,
  }) satisfies ReviewerDto;

const custom = (id: string, name: string): ReviewerDto => ({
  id,
  builtin: false,
  name,
  instructions: 'Look for leaks',
  defaultInstructions: null,
  customized: false,
  enabled: true,
  block: 'advice',
  files: [],
  repoFile: `${id.toUpperCase()}_REVIEW.md`,
  createdAt: '2026-11-01T00:00:00.000Z',
});

const base = '/api/v1/repos/' + REPO_ID + '/reviewers';

function setup(items: ReviewerDto[], extra: Record<string, MockRoute> = {}) {
  const fetchMock = mockFetch({
    'GET /api/v1/repos/by-name/acme/api': () => ({ status: 200, body: REPO }),
    [`GET ${base}`]: () => ({ status: 200, body: { items } }),
    ...extra,
  });
  const result = renderWithProviders(<RepoSettingsPage />, {
    route: '/settings/repos/acme/api',
    path: '/settings/repos/:owner/:repo',
  });
  return { fetchMock, ...result };
}

const editor = (name: string) => within(screen.getByRole('form', { name }));

const bodyOf = (fn: ReturnType<typeof mockFetch>, method: string) => {
  const call = fn.mock.calls.find(([, init]) => init?.method === method);
  return call && JSON.parse(String(call[1]!.body));
};

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

describe('Reviewers card', () => {
  it('shows built-ins with a lock, pre-filled with the default, and saves via PATCH', async () => {
    const patch = vi.fn(() => ({ status: 200, body: builtin('code') }));
    const { fetchMock } = setup([builtin('code'), builtin('tester')], {
      [`PATCH ${base}/code`]: patch,
      [`GET ${base}/code/repo-file`]: () => ({
        status: 200,
        body: {
          status: 'missing',
          content: null,
          viewUrl: '',
          editUrl: 'https://x/new',
        },
      }),
    });
    const user = userEvent.setup();
    await screen.findByText('Code review');
    expect(
      screen.getAllByTitle('Built-in reviewers are always on'),
    ).toHaveLength(2);
    expect(screen.queryByText('Customized')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Code review/ }));
    await screen.findByRole('form', { name: 'Edit Code review' });
    expect(
      editor('Edit Code review').getByLabelText('Instructions'),
    ).toHaveValue('Default code instructions');
    await user.click(
      editor('Edit Code review').getByRole('button', { name: 'Save' }),
    );
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(bodyOf(fetchMock, 'PATCH')).toEqual({
      instructions: 'Default code instructions',
    });
  });

  it('resets a customized built-in after confirming', async () => {
    const del = vi.fn(() => ({ status: 204 }));
    setup(
      [
        builtin('code', { customized: true, instructions: 'Mine' }),
        builtin('tester'),
      ],
      {
        [`DELETE ${base}/code`]: del,
        [`GET ${base}/code/repo-file`]: () => ({
          status: 200,
          body: {
            status: 'missing',
            content: null,
            viewUrl: '',
            editUrl: 'https://x/new',
          },
        }),
      },
    );
    const user = userEvent.setup();
    expect(await screen.findByText('Customized')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Code review/ }));
    await screen.findByRole('form', { name: 'Edit Code review' });
    expect(
      editor('Edit Code review').getByLabelText('Instructions'),
    ).toHaveValue('Mine');
    await user.click(screen.getByRole('button', { name: 'Reset to default' }));
    expect(
      screen.getByText('Reset Code review to the default instructions?'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(del).toHaveBeenCalled());
  });

  it('adds a custom reviewer and shows a 422 inline', async () => {
    const post = vi
      .fn()
      .mockReturnValueOnce({
        status: 422,
        body: {
          error: { code: 'reviewer_invalid', message: 'Bad glob from server' },
        },
      })
      .mockReturnValue({ status: 201, body: custom('security', 'Security') });
    const { fetchMock } = setup([builtin('code'), builtin('tester')], {
      [`POST ${base}`]: post,
    });
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('button', { name: 'Add reviewer' }),
    );
    await screen.findByRole('form', { name: 'New reviewer' });
    const f = editor('New reviewer');
    await user.type(f.getByLabelText('Name'), 'Security');
    await user.type(f.getByLabelText('Instructions'), 'Check auth');
    await user.click(f.getByLabelText(/Can block/));
    await user.click(f.getByText('Advanced'));
    await user.type(f.getByLabelText('File filters'), 'src/**');
    expect(f.getByLabelText('Repo file name')).toHaveAttribute(
      'placeholder',
      'SECURITY_REVIEW.md',
    );
    await user.click(f.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Bad glob from server')).toBeInTheDocument();
    expect(bodyOf(fetchMock, 'POST')).toEqual({
      name: 'Security',
      instructions: 'Check auth',
      enabled: true,
      block: 'block',
      files: ['src/**'],
    });
  });

  it('disables Add reviewer at 5 custom reviewers', async () => {
    const five = ['a', 'b', 'c', 'd', 'e'].map((x) => custom(x, `R ${x}`));
    setup([builtin('code'), builtin('tester'), ...five]);
    expect(
      await screen.findByRole('button', { name: 'Add reviewer' }),
    ).toBeDisabled();
    expect(
      await screen.findByText('Up to 5 custom reviewers'),
    ).toBeInTheDocument();
  });

  describe('preview', () => {
    const open = async (body: unknown, status = 200) => {
      setup([builtin('code'), builtin('tester')], {
        [`GET ${base}/tester/repo-file`]: () => ({ status, body }),
      });
      await userEvent
        .setup()
        .click(await screen.findByRole('button', { name: /Live test/ }));
    };

    it('found', async () => {
      await open({
        status: 'found',
        content: '# Testing rules',
        viewUrl: 'https://x/blob',
        editUrl: 'https://x/edit',
      });
      expect(await screen.findByText('# Testing rules')).toBeInTheDocument();
      expect(
        screen.getByRole('link', { name: /Edit on GitHub/ }),
      ).toHaveAttribute('href', 'https://x/edit');
    });

    it('missing', async () => {
      await open({
        status: 'missing',
        content: null,
        viewUrl: '',
        editUrl: 'https://x/new',
      });
      expect(await screen.findByText(/in your repo yet\./)).toHaveTextContent(
        'No TESTING.md in your repo yet.',
      );
      expect(
        screen.getByRole('link', { name: /Create it on GitHub/ }),
      ).toHaveAttribute('href', 'https://x/new');
    });

    it('error', async () => {
      await open({ status: 'error', content: null, viewUrl: '', editUrl: '' });
      expect(await screen.findByText(/from GitHub\./)).toHaveTextContent(
        "Couldn't load TESTING.md from GitHub.",
      );
    });
  });

  it('scrolls to the card for #reviewers', async () => {
    setup([builtin('code'), builtin('tester')]);
    // setup() renders at the plain route; re-render with the hash
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    mockFetch({
      'GET /api/v1/repos/by-name/acme/api': () => ({ status: 200, body: REPO }),
      [`GET ${base}`]: () => ({
        status: 200,
        body: { items: [builtin('code'), builtin('tester')] },
      }),
    });
    renderWithProviders(<RepoSettingsPage />, {
      route: '/settings/repos/acme/api#reviewers',
      path: '/settings/repos/:owner/:repo',
    });
    await waitFor(() => expect(scroll).toHaveBeenCalled());
    const card = scroll.mock.contexts.at(-1) as HTMLElement;
    expect(card.id).toBe('reviewers');
  });
});
