import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockFetch, renderWithProviders } from '../test/render';
import { withActions } from '../test/actions';
import { NotificationsPage } from './Notifications';

const NOW = new Date().toISOString();
const item = (n: number, over: Record<string, unknown>) => ({
  id: `ntf_0190a3b27c4d7e8f9a0b1c2d3e4f5a${String(n).padStart(2, '0')}`,
  kind: 'pr_ready',
  text: `Item ${n}`,
  href: '/runs/run_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b',
  runId: 'run_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b',
  createdAt: NOW,
  read: false,
  inDashboard: true,
  ...over,
});

const render = (unread: number, items = [] as ReturnType<typeof item>[]) => {
  const list =
    items.length > 0
      ? items
      : Array.from({ length: unread }, (_, i) => item(i + 1, {}));
  mockFetch({
    'GET /api/v1/notifications': () => ({
      status: 200,
      body: { items: list, unreadCount: 0, nextBefore: null },
    }),
  });
  renderWithProviders(withActions(<NotificationsPage />), {
    route: '/notifications',
    path: '/notifications',
  });
};

describe('NotificationsPage actions', () => {
  it('registers Mark all read only when something is unread', async () => {
    render(3);
    expect(
      await screen.findByRole('button', { name: 'action:notifications-read-all' }),
    ).toHaveTextContent('Mark all read');
    expect(screen.getByRole('button', { name: 'Mark all read' })).toBeInTheDocument();
  });

  it('has no Mark all read when everything is read', async () => {
    render(0);
    await screen.findByRole('heading', { name: 'Notifications' });
    expect(screen.queryByRole('button', { name: 'action:notifications-read-all' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull();
  });

  it('has no Mark all read when only needs-you items are unread', async () => {
    render(0, [item(1, { kind: 'input_needed', text: 'Open question' })]);
    await screen.findByText('Open question');
    expect(screen.queryByRole('button', { name: 'action:notifications-read-all' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull();
  });
});

describe('NotificationsPage Needs you', () => {
  it('lists only open needs-you items', async () => {
    render(0, [
      item(1, { kind: 'input_needed', text: 'Open question' }),
      item(2, { kind: 'input_needed', text: 'Answered question', read: true }),
      item(3, { kind: 'github_needed', text: 'Reconnect GitHub please' }),
      item(4, { kind: 'pr_ready', text: 'Your PR is up' }),
    ]);
    await screen.findByText('Your PR is up');
    await userEvent.setup().click(screen.getByRole('tab', { name: 'Needs you' }));
    const panel = screen.getByRole('tabpanel');
    expect(within(panel).getByText('Open question')).toBeInTheDocument();
    expect(within(panel).getByText('Reconnect GitHub please')).toBeInTheDocument();
    expect(within(panel).queryByText('Answered question')).toBeNull();
    expect(within(panel).queryByText('Your PR is up')).toBeNull();
  });
});
