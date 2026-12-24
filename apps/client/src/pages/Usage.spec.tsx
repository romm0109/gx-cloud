import type {
  UsageEntriesResponse,
  UsageEntry,
  UsageView,
} from '@graph-execution-cloud/contracts';
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { mockFetch, renderWithProviders } from '../test/render';
import { UsagePage } from './Usage';

const RUN_ID = 'run_0192f0000000700000000000000000c3';

const H = 3_600_000;

const VIEW: UsageView = {
  hours: {
    grantedMs: 8 * H,
    usedMs: 0,
    leftMs: 8 * H,
    trial: 'none',
    onTrial: false,
    activeRuns: [
      {
        id: RUN_ID,
        title: 'Add audit log',
        status: 'running',
        needsInput: true,
        paused: false,
        counting: false,
        usedMs: 30 * 60_000,
      },
    ],
  },
  limits: {
    activeRuns: 3,
    reposPerRun: 7,
    agentsAtOnce: 3,
    answerWindowMinutes: 180,
  },
  grants: [
    {
      id: 'g3',
      kind: 'admin',
      hours: -5,
      reason: 'Test account',
      createdAt: '2026-11-19T10:00:00.000Z',
    },
    {
      id: 'g2',
      kind: 'admin',
      hours: 5,
      reason: null,
      createdAt: '2026-11-18T10:00:00.000Z',
    },
    {
      id: 'g1',
      kind: 'trial',
      hours: 10,
      reason: null,
      createdAt: '2026-11-17T10:00:00.000Z',
    },
  ],
  contactEmail: 'help@example.com',
  entries: [
    {
      day: '2026-11-20',
      runId: RUN_ID,
      runTitle: 'Add audit log',
      ms: 72 * 60_000,
      refunded: false,
      reason: null,
    },
    {
      day: '2026-11-19',
      runId: 'run_b',
      runTitle: 'Webhook retries',
      ms: 40 * 60_000,
      refunded: true,
      reason: 'sign_in_timeout',
    },
  ],
  hasMoreEntries: false,
};

/** `n` entries, one a day back from 2026-11-20, each on its own run titled `Run <offset + i>`. */
function entries(n: number, offset = 0): UsageEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    day: new Date(Date.parse('2026-11-20T00:00:00Z') - (offset + i) * 86_400_000)
      .toISOString()
      .slice(0, 10),
    runId: `run_${offset + i}`,
    runTitle: `Run ${offset + i}`,
    ms: 60_000,
    refunded: false,
    reason: null,
  }));
}

/** A controllable IntersectionObserver: `fire()` reports every observed element as in view. */
class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  readonly elements = new Set<Element>();
  constructor(private readonly cb: IntersectionObserverCallback) {
    MockIntersectionObserver.instances.push(this);
  }
  observe(el: Element) {
    this.elements.add(el);
  }
  unobserve(el: Element) {
    this.elements.delete(el);
  }
  disconnect() {
    this.elements.clear();
  }
  takeRecords() {
    return [];
  }
  static fire() {
    for (const o of MockIntersectionObserver.instances) {
      if (o.elements.size === 0) continue;
      const records = [...o.elements].map(
        (target) =>
          ({ target, isIntersecting: true }) as IntersectionObserverEntry,
      );
      o.cb(records, o as unknown as IntersectionObserver);
    }
  }
}

describe('UsagePage', () => {
  it('shows the balance, the rules, the grants, the limits and the ledger', async () => {
    mockFetch({ 'GET /api/v1/usage': () => ({ status: 200, body: VIEW }) });
    renderWithProviders(<UsagePage />);

    expect(await screen.findByText('8 h left')).toBeInTheDocument();
    expect(screen.getByText('Working hours')).toBeInTheDocument();
    expect(
      screen.getByRole('meter', { name: 'Working hours left' }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Resets at/)).toBeNull();
    expect(screen.queryByText(/a day/)).toBeNull();
    expect(
      screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent),
    ).toEqual([
      'Balance',
      'How hours count',
      'Hours added',
      'Plan limits',
      'Working time by day',
    ]);

    const balance = screen.getByRole('region', { name: 'Balance' });
    expect(
      within(balance).getByRole('link', { name: 'help@example.com' }),
    ).toHaveAttribute(
      'href',
      'mailto:help@example.com?subject=More%20gx%20Cloud%20hours',
    );
    expect(balance).toHaveTextContent('Need more hours? Email help@example.com');

    expect(
      screen.getByRole('region', { name: 'How hours count' }),
    ).toHaveTextContent(
      "Hours count only while a run is building. Waiting for you, setup and opening PRs don't count. Runs that fail on our side are refunded. If your hours run out, the run saves its work and you can resume it within 30 days. Hours never expire.",
    );

    const grants = within(
      screen.getByRole('region', { name: 'Hours added' }),
    ).getAllByRole('listitem');
    expect(grants.map((g) => g.textContent)).toEqual([
      'Removed by gx · −5 h · Test account',
      'Added by gx · +5 h',
      'Free trial · +10 h',
    ]);

    const active = screen.getByRole('list', { name: 'Active runs' });
    expect(
      within(active).getByRole('link', { name: 'Add audit log' }),
    ).toHaveAttribute('href', `/runs/${RUN_ID}`);
    expect(within(active).getByText('Needs your input')).toBeInTheDocument();
    expect(within(active).getByText('30 min used')).toBeInTheDocument();

    const limits = screen.getByRole('region', { name: 'Plan limits' });
    expect(within(limits).getAllByRole('term').map((t) => t.textContent)).toEqual([
      'Runs at once',
      'Repos per run',
      'Agents at once',
      'Time to answer questions',
    ]);
    expect(within(limits).getByText('Runs at once').nextSibling).toHaveTextContent('3');
    expect(
      within(limits).getByText('Time to answer questions').nextSibling,
    ).toHaveTextContent('3 h');

    const ledger = screen.getByRole('list', { name: 'Working time by day' });
    const rows = within(ledger).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Add audit log · 2026-11-20 · 1 h 12 min');
    expect(rows[1]).toHaveTextContent(
      'Webhook retries · 2026-11-19 · 0 min · refunded: sign-in timed out',
    );
  });

  it("shows a deleted run's hours as Deleted run, with no link", async () => {
    mockFetch({
      'GET /api/v1/usage': () => ({
        status: 200,
        body: {
          ...VIEW,
          entries: [
            {
              day: '2026-11-18',
              runId: null,
              runTitle: null,
              ms: 90 * 60_000,
              refunded: false,
              reason: null,
            },
          ],
        },
      }),
    });
    renderWithProviders(<UsagePage />);
    const ledger = await screen.findByRole('list', {
      name: 'Working time by day',
    });
    const [row] = within(ledger).getAllByRole('listitem');
    expect(row).toHaveTextContent('Deleted run · 2026-11-18 · 1 h 30 min');
    expect(within(row!).queryByRole('link')).toBeNull();
  });

  it('sells no plans', async () => {
    mockFetch({ 'GET /api/v1/usage': () => ({ status: 200, body: VIEW }) });
    renderWithProviders(<UsagePage />);
    await screen.findByText('8 h left');
    expect(screen.queryByRole('heading', { name: 'Plans' })).toBeNull();
    expect(screen.queryByText(/\$29|\$79/)).toBeNull();
    expect(screen.queryByText(/Contact us to upgrade/)).toBeNull();
    expect(screen.queryByText(/per month|\/ month/)).toBeNull();
    expect(screen.queryByText(/plan ·/i)).toBeNull();
  });

  it('heads the page with the free trial while only the trial is granted', async () => {
    mockFetch({
      'GET /api/v1/usage': () => ({
        status: 200,
        body: {
          ...VIEW,
          hours: {
            ...VIEW.hours,
            grantedMs: 10 * H,
            leftMs: 10 * H,
            trial: 'active',
            onTrial: true,
          },
          grants: [VIEW.grants[2]!],
        },
      }),
    });
    renderWithProviders(<UsagePage />);
    expect(await screen.findByText('Free trial · 10 h')).toBeInTheDocument();
    expect(screen.getByText('10 h left of your free trial')).toBeInTheDocument();
  });

  it('shows "No active run" when nothing runs', async () => {
    mockFetch({
      'GET /api/v1/usage': () => ({
        status: 200,
        body: { ...VIEW, hours: { ...VIEW.hours, activeRuns: [] }, entries: [] },
      }),
    });
    renderWithProviders(<UsagePage />);
    expect(await screen.findByText('No active run')).toBeInTheDocument();
    expect(
      screen.getByText('No working time in the last 30 days.'),
    ).toBeInTheDocument();
  });

  describe('the ledger', () => {
    beforeEach(() => {
      MockIntersectionObserver.instances = [];
      vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
    });

    const rows = () =>
      within(
        screen.getByRole('list', { name: 'Working time by day' }),
      ).getAllByRole('listitem');

    it('shows the latest 5, then "Show more" fetches pages of 20 as the end scrolls into view', async () => {
      const pages: Record<string, UsageEntriesResponse> = {
        '': { entries: entries(20), nextCursor: 'c1' },
        c1: { entries: entries(20, 20), nextCursor: 'c2' },
        c2: { entries: entries(7, 40), nextCursor: null },
      };
      const fetch = mockFetch({
        'GET /api/v1/usage': () => ({
          status: 200,
          body: { ...VIEW, entries: entries(5), hasMoreEntries: true },
        }),
        'GET /api/v1/usage/entries': ({ url }) => {
          const q = new URL(url, 'http://localhost').searchParams;
          expect(q.get('limit')).toBe('20');
          return { status: 200, body: pages[q.get('cursor') ?? ''] };
        },
      });
      const entryCalls = () =>
        fetch.mock.calls
          .filter(([u]) => String(u).includes('/usage/entries'))
          .map(([u]) => String(u));
      renderWithProviders(<UsagePage />);

      await screen.findByRole('link', { name: 'Run 4' });
      expect(rows()).toHaveLength(5);
      expect(entryCalls()).toHaveLength(0);

      fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
      await screen.findByRole('link', { name: 'Run 19' });
      expect(rows()).toHaveLength(20);
      expect(entryCalls()).toEqual(['/api/v1/usage/entries?limit=20']);
      expect(
        screen.queryByRole('button', { name: 'Show more' }),
      ).not.toBeInTheDocument();

      await waitFor(() =>
        expect(screen.getByTestId('usage-ledger-sentinel')).toBeInTheDocument(),
      );
      act(() => MockIntersectionObserver.fire());
      await screen.findByRole('link', { name: 'Run 39' });
      expect(rows()).toHaveLength(40);
      expect(entryCalls()[1]).toBe('/api/v1/usage/entries?limit=20&cursor=c1');

      await waitFor(() =>
        expect(screen.getByTestId('usage-ledger-sentinel')).toBeInTheDocument(),
      );
      act(() => MockIntersectionObserver.fire());
      await screen.findByRole('link', { name: 'Run 46' });
      expect(rows()).toHaveLength(47);
      expect(entryCalls()[2]).toBe('/api/v1/usage/entries?limit=20&cursor=c2');

      // The history ended: no sentinel, no more fetches.
      await waitFor(() =>
        expect(
          screen.queryByTestId('usage-ledger-sentinel'),
        ).not.toBeInTheDocument(),
      );
      act(() => MockIntersectionObserver.fire());
      expect(entryCalls()).toHaveLength(3);
    });

    it('has no "Show more" when the 5 are all there is', async () => {
      mockFetch({
        'GET /api/v1/usage': () => ({
          status: 200,
          body: { ...VIEW, entries: entries(5), hasMoreEntries: false },
        }),
      });
      renderWithProviders(<UsagePage />);
      await screen.findByRole('link', { name: 'Run 4' });
      expect(
        screen.queryByRole('button', { name: 'Show more' }),
      ).not.toBeInTheDocument();
    });
  });
});
