import type { ConnectedAppDto } from '@graph-execution-cloud/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MCP_URL } from '../../data/agentSnippets';
import { mockFetch, renderWithProviders } from '../../test/render';
import { ConnectedAppsSection, relativeTime } from './Sections';
import { SettingsPage } from './Settings';

const CLAUDE: ConnectedAppDto = {
  id: 'grant-abc_123',
  clientName: 'Claude',
  clientUri: null,
  connectedAt: '2026-11-02T10:00:00.000Z',
  lastUsedAt: null,
};
const CODEX: ConnectedAppDto = {
  id: 'grant-def_456',
  clientName: 'Codex',
  clientUri: 'https://openai.com/codex',
  connectedAt: '2026-08-01T10:00:00.000Z',
  lastUsedAt: '2026-08-20T10:00:00.000Z',
};

describe('relativeTime', () => {
  const now = new Date('2026-11-23T12:00:00.000Z');
  it.each([
    ['2026-11-23T11:59:30.000Z', 'just now'],
    ['2026-11-23T11:55:00.000Z', '5 minutes ago'],
    ['2026-11-22T12:00:00.000Z', 'yesterday'],
    ['2026-11-20T12:00:00.000Z', '3 days ago'],
    ['2026-08-20T12:00:00.000Z', '3 months ago'],
  ])('%s → %s', (iso, text) => {
    expect(relativeTime(iso, now)).toBe(text);
  });
});

describe('ConnectedAppsSection', () => {
  it('lists the apps with when they connected and were last used', async () => {
    mockFetch({
      'GET /api/v1/connected-apps': () => ({
        status: 200,
        body: { items: [CLAUDE, CODEX] },
      }),
    });
    renderWithProviders(<ConnectedAppsSection />);

    expect(
      screen.getByRole('heading', { name: 'Connected apps' }),
    ).toBeInTheDocument();
    const rowA = (await screen.findByText('Claude')).closest('tr')!;
    expect(within(rowA).getByText('Connected 2 Nov 2026')).toBeInTheDocument();
    expect(within(rowA).getByText('Never used')).toBeInTheDocument();
    expect(
      within(rowA).getByRole('button', { name: 'Disconnect Claude' }),
    ).toBeInTheDocument();

    const rowB = screen.getByText('Codex').closest('tr')!;
    expect(within(rowB).getByText('Connected 1 Aug 2026')).toBeInTheDocument();
    expect(within(rowB).getByText(/^Last used .+ ago$/)).toBeInTheDocument();
  });

  it('asks in the page before disconnecting; Keep closes, Disconnect sends DELETE', async () => {
    let items = [CLAUDE];
    const fetchMock = mockFetch({
      'GET /api/v1/connected-apps': () => ({ status: 200, body: { items } }),
      [`DELETE /api/v1/connected-apps/${CLAUDE.id}`]: () => {
        items = [];
        return { status: 204 };
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<ConnectedAppsSection />);

    const row = (await screen.findByText('Claude')).closest('tr')!;
    await user.click(
      within(row).getByRole('button', { name: 'Disconnect Claude' }),
    );
    const prompt =
      'Disconnect Claude? It will need your approval to connect again.';
    expect(within(row).getByText(prompt)).toBeInTheDocument();

    await user.click(within(row).getByRole('button', { name: 'Keep' }));
    expect(screen.queryByText(prompt)).toBeNull();
    expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE'),
    ).toBe(false);

    await user.click(
      within(row).getByRole('button', { name: 'Disconnect Claude' }),
    );
    await user.click(within(row).getByRole('button', { name: 'Disconnect' }));

    expect(
      await screen.findByText('Disconnected “Claude”.'),
    ).toBeInTheDocument();
    const del = fetchMock.mock.calls.find(
      ([, init]) => init?.method === 'DELETE',
    )!;
    expect(String(del[0])).toContain(`/api/v1/connected-apps/${CLAUDE.id}`);
    expect(await screen.findByText(/No apps connected\./)).toBeInTheDocument();
  });

  it('shows the error and keeps the confirmation when disconnecting fails', async () => {
    mockFetch({
      'GET /api/v1/connected-apps': () => ({
        status: 200,
        body: { items: [CLAUDE] },
      }),
      [`DELETE /api/v1/connected-apps/${CLAUDE.id}`]: () => ({
        status: 404,
        body: {
          error: {
            code: 'connected_app_not_found',
            message: "This app isn't connected anymore.",
          },
        },
      }),
    });
    const user = userEvent.setup();
    renderWithProviders(<ConnectedAppsSection />);
    const row = (await screen.findByText('Claude')).closest('tr')!;
    await user.click(
      within(row).getByRole('button', { name: 'Disconnect Claude' }),
    );
    await user.click(within(row).getByRole('button', { name: 'Disconnect' }));
    expect(
      await screen.findByText("This app isn't connected anymore."),
    ).toBeInTheDocument();
  });

  it('shows the MCP URL to copy when nothing is connected', async () => {
    mockFetch({
      'GET /api/v1/connected-apps': () => ({
        status: 200,
        body: { items: [] },
      }),
    });
    renderWithProviders(<ConnectedAppsSection />);
    expect(
      await screen.findByText(
        'No apps connected. To use gx from Claude on the web, desktop or phone, add a custom connector with this URL:',
      ),
    ).toBeInTheDocument();
    expect(screen.getByDisplayValue(MCP_URL)).toBeInTheDocument();
  });

  it('shows a load error with Try again', async () => {
    let fail = true;
    mockFetch({
      'GET /api/v1/connected-apps': () =>
        fail
          ? {
              status: 500,
              body: { error: { code: 'internal', message: 'Server down.' } },
            }
          : { status: 200, body: { items: [CLAUDE] } },
    });
    const user = userEvent.setup();
    renderWithProviders(<ConnectedAppsSection />);
    expect(await screen.findByText('Server down.')).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByText('Claude')).toBeInTheDocument());
  });
});

describe('Settings page', () => {
  it('lists Connected apps right after Connect your agent, in the nav and on the page', async () => {
    mockFetch({
      'GET /api/v1/connected-apps': () => ({
        status: 200,
        body: { items: [] },
      }),
    });
    renderWithProviders(<SettingsPage />);
    const nav = screen.getByRole('navigation', { name: 'Settings' });
    const labels = within(nav)
      .getAllByRole('link')
      .map((a) => a.textContent);
    expect(labels.indexOf('Connected apps')).toBe(
      labels.indexOf('Connect your agent') + 1,
    );

    const ids = Array.from(
      document.querySelectorAll('.settings-main > section'),
    ).map((s) => s.id);
    expect(ids.indexOf('connected-apps')).toBe(ids.indexOf('agent') + 1);
  });
});
