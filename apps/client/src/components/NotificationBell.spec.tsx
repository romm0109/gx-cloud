import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toAppNotification } from '../api/notifications';
import { mockFetch, renderWithProviders } from '../test/render';
import { NotificationBell } from './NotificationBell';
import { NotificationItem } from './NotificationItem';

const NOW = new Date();
const item = (over: Record<string, unknown>) => ({
  id: 'ntf_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b',
  kind: 'pr_ready',
  text: 'PR ready for acme/api',
  href: '/runs/run_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b',
  runId: 'run_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b',
  createdAt: NOW.toISOString(),
  read: false,
  inDashboard: true,
  ...over,
});

describe('NotificationBell', () => {
  it('the badge is the server count of open needs-you items, and marks all read', async () => {
    let readAll = false;
    const fetch = mockFetch({
      'GET /api/v1/notifications': () => ({
        status: 200,
        body: {
          items: [
            item({ read: readAll }),
            item({
              id: 'ntf_0190a3b27c4d7e8f9a0b1c2d3e4f5a6e',
              kind: 'input_needed',
              text: 'Which cache?',
            }),
            item({
              id: 'ntf_0190a3b27c4d7e8f9a0b1c2d3e4f5a6c',
              kind: 'run_failed',
              text: 'Run failed',
              inDashboard: false,
              read: readAll,
            }),
            item({
              id: 'ntf_0190a3b27c4d7e8f9a0b1c2d3e4f5a6d',
              kind: 'some_future_kind',
              text: 'Unknown',
            }),
          ],
          // Mark all read leaves needs-you items open, so the badge stays.
          unreadCount: 1,
          nextBefore: null,
        },
      }),
      'POST /api/v1/notifications/read-all': () => {
        readAll = true;
        return { status: 204 };
      },
    });
    renderWithProviders(<NotificationBell />);
    const bell = await screen.findByRole('button', {
      name: 'Notifications, 1 need you',
    });
    const user = userEvent.setup();
    await user.click(bell);
    expect(screen.getByText('PR ready for acme/api')).toBeInTheDocument();
    expect(screen.queryByText('Unknown')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(
          ([url, init]) =>
            String(url) === '/api/v1/notifications/read-all' &&
            init?.method === 'POST',
        ),
      ).toBe(true),
    );
    // The PR item reads as read; the open question is still open, so the button goes away
    // and the badge still counts it.
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Mark all read' }),
      ).toBeNull(),
    );
    expect(
      screen.getByRole('button', { name: 'Notifications, 1 need you' }),
    ).toBeInTheDocument();
  });

  it('has no Mark all read when only needs-you items are unread', async () => {
    mockFetch({
      'GET /api/v1/notifications': () => ({
        status: 200,
        body: {
          items: [item({ kind: 'input_needed', text: 'Which cache?' })],
          unreadCount: 1,
          nextBefore: null,
        },
      }),
    });
    renderWithProviders(<NotificationBell />);
    await userEvent
      .setup()
      .click(
        await screen.findByRole('button', { name: 'Notifications, 1 need you' }),
      );
    expect(screen.getByText('Which cache?')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull();
  });
});

describe('NotificationItem click', () => {
  const posts = (fetch: ReturnType<typeof mockFetch>) =>
    fetch.mock.calls
      .filter(([, init]) => init?.method === 'POST')
      .map(([url]) => String(url));

  it('opening a needs-you item marks it read', async () => {
    const fetch = mockFetch({
      'POST /api/v1/notifications/ntf_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b/read':
        () => ({ status: 204 }),
    });
    const n = toAppNotification(
      item({ kind: 'input_needed', text: 'Which cache?' }) as never,
      NOW,
    );
    renderWithProviders(
      <ul>
        <NotificationItem n={n} variant="page" />
      </ul>,
    );
    await userEvent.setup().click(screen.getByText('Which cache?'));
    await waitFor(() =>
      expect(posts(fetch)).toEqual([
        '/api/v1/notifications/ntf_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b/read',
      ]),
    );
  });

  it('opening another kind marks it read', async () => {
    const fetch = mockFetch({
      'POST /api/v1/notifications/ntf_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b/read':
        () => ({ status: 204 }),
    });
    const n = toAppNotification(item({}) as never, NOW);
    renderWithProviders(
      <ul>
        <NotificationItem n={n} variant="page" />
      </ul>,
    );
    await userEvent.setup().click(screen.getByText('PR ready for acme/api'));
    await waitFor(() =>
      expect(posts(fetch)).toEqual([
        '/api/v1/notifications/ntf_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b/read',
      ]),
    );
  });
});

describe('NotificationBell in rail mode', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('the rail bell opens the notification center with a See all link', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q === '(min-width: 600px) and (pointer: coarse)',
      media: q,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    mockFetch({
      'GET /api/v1/notifications': () => ({
        status: 200,
        body: { items: [item({})], unreadCount: 1, nextBefore: null },
      }),
    });
    renderWithProviders(<NotificationBell variant="rail" />);
    const btn = await screen.findByRole('button', { name: 'Notifications, 1 need you' });
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    await userEvent.setup().click(btn);
    expect(btn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('PR ready for acme/api')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /See all/ })).toHaveAttribute(
      'href',
      '/notifications',
    );
  });

  it('tapping the scrim behind the notification center closes it', async () => {
    mockFetch({
      'GET /api/v1/notifications': () => ({
        status: 200,
        body: { items: [item({})], unreadCount: 1, nextBefore: null },
      }),
    });
    const { container } = renderWithProviders(<NotificationBell />);
    const btn = await screen.findByRole('button', { name: 'Notifications, 1 need you' });
    await userEvent.setup().click(btn);
    expect(btn).toHaveAttribute('aria-expanded', 'true');
    await userEvent.setup().click(container.querySelector('.nb-scrim')!);
    expect(btn).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('toAppNotification', () => {
  it('shows HH:mm today and D MMM before', () => {
    const now = new Date(2026, 10, 19, 15, 0);
    const today = toAppNotification(
      item({ createdAt: new Date(2026, 10, 19, 9, 5).toISOString() }) as never,
      now,
    );
    expect(today).toMatchObject({
      time: '09:05',
      group: 'today',
      unread: true,
    });
    const earlier = toAppNotification(
      item({
        createdAt: new Date(2026, 10, 2, 9, 5).toISOString(),
        read: true,
      }) as never,
      now,
    );
    expect(earlier).toMatchObject({
      time: '2 Nov',
      group: 'earlier',
      unread: false,
    });
  });
});
