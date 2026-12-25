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

const VIEW: UsageView = {
  activeRuns: [
    {
      id: RUN_ID,
      title: 'Add audit log',
      status: 'running',
      needsInput: true,
      paused: false,
      usedMs: 30 * 60_000,
    },
  ],
  entries: [
    {
      day: '2026-11-20',
      runId: RUN_ID,
      runTitle: 'Add audit log',
      ms: 72 * 60_000,
    },
    {
      day: '2026-11-19',
      runId: 'run_b',
      runTitle: 'Webhook retries',
      ms: 40 * 60_000,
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
  it('shows the active runs and the working time by day, and no limits', async () => {
    mockFetch({ 'GET /api/v1/usage': () => ({ status: 200, body: VIEW }) });
    renderWithProviders(<UsagePage />);

    expect(
      (await screen.findAllByRole('heading', { level: 2 })).map(
        (h) => h.textContent,
      ),
    ).toEqual(['Active runs', 'Working time by day']);
    expect(screen.queryByRole('meter')).toBeNull();

    const active = screen.getByRole('list', { name: 'Active runs' });
    expect(
      within(active).getByRole('link', { name: 'Add audit log' }),
    ).toHaveAttribute('href', `/runs/${RUN_ID}`);
    expect(within(active).getByText('Needs your input')).toBeInTheDocument();
    expect(within(active).getByText('30 min used')).toBeInTheDocument();

    const ledger = screen.getByRole('list', { name: 'Working time by day' });
    const rows = within(ledger).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Add audit log · 2026-11-20 · 1 h 12 min');
    expect(rows[1]).toHaveTextContent('Webhook retries · 2026-11-19 · 40 min');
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

  it('shows "No active run" when nothing runs', async () => {
    mockFetch({
      'GET /api/v1/usage': () => ({
        status: 200,
        body: { ...VIEW, activeRuns: [], entries: [] },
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
