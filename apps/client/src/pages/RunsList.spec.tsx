import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach } from 'vitest';
import { mockFetch, renderWithProviders } from '../test/render';
import { stubMedia, withActions } from '../test/actions';
import { TWO_COLUMN_QUERY, RAIL_QUERY } from '../layout/breakpoints';
import { RunsListPage } from './RunsList';

const base = {
  provider: 'claude' as const,
  endReason: null,
  endDetail: null,
  paused: false,
  compute: { usedMs: 0, counting: false },
  endedAt: null,
};

const RUNNING = {
  ...base,
  id: 'run_0192f0000000700000000000000000a1',
  title: 'Add audit log',
  status: 'running',
  repos: [
    {
      fullName: 'acme/api',
      baseBranch: 'main',
      headBranch: 'gx/run_a1',
      prNumber: null,
      prUrl: null,
      prState: null,
      position: 0,
      engineGraph: null,
    },
  ],
  tasksDone: 1,
  tasksTotal: 4,
  needsInput: true,
  createdAt: new Date().toISOString(),
  url: 'http://app.test/runs/run_0192f0000000700000000000000000a1',
};

const DONE = {
  ...base,
  id: 'run_0192f0000000700000000000000000b2',
  title: 'CSV export',
  status: 'done',
  repos: [
    {
      fullName: 'acme/web',
      baseBranch: 'main',
      headBranch: 'gx/run_b2',
      prNumber: 12,
      prUrl: 'https://github.com/acme/web/pull/12',
      prState: 'ready',
      position: 0,
      engineGraph: null,
    },
  ],
  tasksDone: 3,
  tasksTotal: 3,
  needsInput: false,
  createdAt: '2026-11-01T10:00:00.000Z',
  endedAt: '2026-11-01T11:00:00.000Z',
  url: 'http://app.test/runs/run_0192f0000000700000000000000000b2',
};

const OUT_OF_HOURS = {
  ...DONE,
  id: 'run_0192f0000000700000000000000000c3',
  title: 'Slow migration',
  status: 'cancelled',
  endReason: 'out_of_hours',
  createdAt: new Date(Date.now() - 3 * 24 * 3600_000).toISOString(),
  endedAt: new Date(Date.now() - 24 * 3600_000).toISOString(),
};

describe('RunsListPage', () => {
  it('labels an out_of_hours run that can still be resumed', async () => {
    mockFetch({
      'GET /api/v1/runs': () => ({
        status: 200,
        body: { runs: [OUT_OF_HOURS] },
      }),
    });
    renderWithProviders(<RunsListPage />, { route: '/runs', path: '/runs' });
    expect(
      (await screen.findAllByText('Out of hours · can resume')).length,
    ).toBeGreaterThan(0);
  });
});

describe('RunsListPage', () => {
  beforeEach(() => {
    mockFetch({
      'GET /api/v1/runs': () => ({
        status: 200,
        body: { runs: [RUNNING, DONE] },
      }),
      'GET /api/v1/usage/balance': () => ({
        status: 200,
        body: {
          grantedMs: 28_800_000,
          usedMs: 23_400_000,
          leftMs: 5_400_000,
          trial: 'none',
          onTrial: false,
          activeRuns: [],
        },
      }),
    });
  });

  it('shows the hours balance meter with the time left', async () => {
    renderWithProviders(<RunsListPage />, { route: '/runs', path: '/runs' });
    const meter = await screen.findByRole('meter', {
      name: 'Working hours left',
    });
    expect(meter).toHaveAttribute('aria-valuetext', '1 h 30 min left');
    expect(screen.getByText('1 h 30 min left')).toBeInTheDocument();
    expect(screen.queryByText(/Resets at/)).toBeNull();
    expect(screen.queryByText(/runs left today/)).toBeNull();
  });

  it('shows the fetched runs and the "Needs your input" marker', async () => {
    renderWithProviders(<RunsListPage />, { route: '/runs', path: '/runs' });
    expect(screen.getByText('Loading runs…')).toBeInTheDocument();
    const first = await screen.findByRole('link', { name: 'Add audit log' });
    expect(
      screen.getByRole('link', { name: 'CSV export' }),
    ).toBeInTheDocument();
    const row = first.closest('tr')!;
    const marker = within(row).getByRole('link', { name: /Needs your input/ });
    expect(marker).toHaveAttribute('href', `/runs/${RUNNING.id}`);
    expect(within(row).getByText('1 / 4')).toBeInTheDocument();
    const doneRow = screen
      .getByRole('link', { name: 'CSV export' })
      .closest('tr')!;
    expect(
      within(doneRow).queryByRole('link', { name: /Needs your input/ }),
    ).toBeNull();
    expect(
      within(doneRow).getByRole('link', { name: 'acme/web#12' }),
    ).toBeInTheDocument();
  });

  it('shows a queued run with the Queued label and that it waits for a free sandbox', async () => {
    const QUEUED = {
      ...RUNNING,
      id: 'run_0192f0000000700000000000000000c9',
      title: 'Queued work',
      status: 'queued',
      queuePosition: 2,
      needsInput: false,
      tasksDone: 0,
      tasksTotal: 0,
    };
    mockFetch({
      'GET /api/v1/runs': () => ({
        status: 200,
        body: { runs: [QUEUED, DONE] },
      }),
      'GET /api/v1/usage/balance': () => ({
        status: 200,
        body: {
          grantedMs: 28_800_000,
          usedMs: 0,
          leftMs: 28_800_000,
          trial: 'none',
          onTrial: false,
          activeRuns: [],
        },
      }),
    });
    renderWithProviders(<RunsListPage />, { route: '/runs', path: '/runs' });
    const row = (
      await screen.findByRole('link', { name: 'Queued work' })
    ).closest('tr')!;
    expect(within(row).getByText('Queued')).toBeInTheDocument();
    expect(
      within(row).getByText('Waiting for a free sandbox: 1 ahead of you'),
    ).toBeInTheDocument();
    const doneRow = screen
      .getByRole('link', { name: 'CSV export' })
      .closest('tr')!;
    expect(within(doneRow).queryByText(/free sandbox/)).toBeNull();
  });

  it('shows each run’s provider in the Agent column', async () => {
    mockFetch({
      'GET /api/v1/runs': () => ({
        status: 200,
        body: { runs: [{ ...RUNNING, provider: 'codex' }, DONE] },
      }),
      'GET /api/v1/usage/balance': () => ({
        status: 200,
        body: {
          grantedMs: 28_800_000,
          usedMs: 0,
          leftMs: 28_800_000,
          trial: 'none',
          onTrial: false,
          activeRuns: [],
        },
      }),
    });
    renderWithProviders(<RunsListPage />, { route: '/runs', path: '/runs' });
    const codexRow = (
      await screen.findByRole('link', { name: 'Add audit log' })
    ).closest('tr')!;
    expect(
      screen.getByRole('columnheader', { name: 'Agent' }),
    ).toBeInTheDocument();
    expect(within(codexRow).getByTestId('provider-chip')).toHaveTextContent(
      'Codex',
    );
    const claudeRow = screen
      .getByRole('link', { name: 'CSV export' })
      .closest('tr')!;
    expect(within(claudeRow).getByTestId('provider-chip')).toHaveTextContent(
      'Claude',
    );
  });

  it('loads a run once the pointer reaches its row, so its page opens complete', async () => {
    const detail = vi.fn(() => ({ status: 404, body: {} }));
    mockFetch({
      'GET /api/v1/runs': () => ({ status: 200, body: { runs: [DONE] } }),
      [`GET /api/v1/runs/${DONE.id}`]: detail,
    });
    renderWithProviders(<RunsListPage />, { route: '/runs', path: '/runs' });
    const title = await screen.findByRole('link', { name: 'CSV export' });
    expect(detail).not.toHaveBeenCalled();
    fireEvent.pointerEnter(title);
    await waitFor(() => expect(detail).toHaveBeenCalled());
  });

  it('filters finished runs', async () => {
    renderWithProviders(<RunsListPage />, {
      route: '/runs?filter=finished',
      path: '/runs',
    });
    expect(
      await screen.findByRole('link', { name: 'CSV export' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Add audit log' })).toBeNull();
  });

  it('shows the error message when loading fails', async () => {
    mockFetch({
      'GET /api/v1/runs': () => ({
        status: 500,
        body: {
          error: {
            code: 'internal_error',
            message: 'Something went wrong on our side. Try again.',
          },
        },
      }),
    });
    renderWithProviders(<RunsListPage />, { route: '/runs', path: '/runs' });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Something went wrong on our side. Try again.',
    );
  });

  it('shows the empty state without fetching for ?empty=1', async () => {
    const fetch = mockFetch({});
    renderWithProviders(<RunsListPage />, {
      route: '/runs?empty=1',
      path: '/runs',
    });
    expect(
      screen.getByRole('heading', { name: 'No runs yet' }),
    ).toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('has no sample-run tour link', async () => {
    renderWithProviders(<RunsListPage />, { route: '/runs', path: '/runs' });
    await screen.findByRole('link', { name: 'Add audit log' });
    expect(
      screen.queryByRole('link', { name: 'Tour a sample run' }),
    ).toBeNull();
  });
});

describe('RunsListPage layouts', () => {
  afterEach(() => vi.unstubAllGlobals());
  const routes = {
    'GET /api/v1/runs': () => ({
      status: 200,
      body: { runs: [RUNNING, DONE] },
    }),
    'GET /api/v1/usage/balance': () => ({
      status: 200,
      body: {
        grantedMs: 28_800_000,
        usedMs: 0,
        leftMs: 28_800_000,
        trial: 'none',
        onTrial: false,
        activeRuns: [],
      },
    }),
  };

  it('in two-column rail mode one click opens the run', async () => {
    stubMedia([RAIL_QUERY, TWO_COLUMN_QUERY]);
    mockFetch(routes);
    const { router } = renderWithProviders(withActions(<RunsListPage />), {
      route: '/runs',
      path: '/runs',
    });
    fireEvent.click(await screen.findByRole('link', { name: 'Add audit log' }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/runs/${RUNNING.id}`),
    );
    expect(screen.queryByRole('region', { name: 'Run preview' })).toBeNull();
  });

  it('registers Connect your agent as primary on the empty state', async () => {
    mockFetch(routes);
    renderWithProviders(withActions(<RunsListPage />), {
      route: '/runs?empty=1',
      path: '/runs',
    });
    const connect = await screen.findByRole('button', {
      name: 'action:runs-connect',
    });
    expect(connect).toHaveAttribute('data-kind', 'primary');
    expect(connect).toHaveAttribute('data-to', '/settings#agent');
    expect(
      screen.queryByRole('button', { name: 'action:runs-tour' }),
    ).toBeNull();
  });
});
