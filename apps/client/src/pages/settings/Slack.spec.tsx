import type {
  NotificationPrefsDto,
  SettingsDto,
  SlackConnectionDto,
} from '@graph-execution-cloud/contracts';
import {
  NOTIFICATION_CHANNEL_VALUES,
  NOTIFICATION_KIND_VALUES,
} from '@graph-execution-cloud/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockFetch, renderWithProviders } from '../../test/render';
import { IntegrationsSection, NotificationsSection } from './Sections';

const settings = (slack: boolean): SettingsDto => ({
  defaultProvider: 'claude',
  models: {
    claude: { strong: 'claude-opus-5-5', light: 'claude-sonnet-5-5' },
    codex: { strong: 'gpt-6.2-sol', light: 'gpt-6-luna' },
  },
  defaultAutonomy: 'ask',
  defaultTaskApproval: false,
  slicePrs: true,
  prSize: 'bigger',
  timezone: null,
  features: { slack, codex: false },
});

/** Both cards, as the Settings page shows them. */
const Cards = () => (
  <>
    <NotificationsSection />
    <IntegrationsSection />
  </>
);

const PREFS = {
  prefs: Object.fromEntries(
    NOTIFICATION_KIND_VALUES.map((k) => [
      k,
      Object.fromEntries(
        NOTIFICATION_CHANNEL_VALUES.map((c) => [c, c !== 'slack']),
      ),
    ]),
  ),
} as NotificationPrefsDto;
const WEBHOOK = 'https://hooks.slack.com/services/T000/B000/XXXXabc123';
const CONNECTED: SlackConnectionDto = {
  connected: true,
  hint: '…abc123',
  channelName: null,
  connectedAt: '2026-11-19T12:00:00.000Z',
};

describe('Slack with features.slack off (the default)', () => {
  it('shows Slack as "Coming soon" in Integrations, with no controls, and hides the Slack column', async () => {
    const fetchMock = mockFetch({
      'GET /api/v1/settings': () => ({ status: 200, body: settings(false) }),
      'GET /api/v1/settings/notifications': () => ({
        status: 200,
        body: PREFS,
      }),
    });
    renderWithProviders(<Cards />);

    const row = await screen.findByTestId('integration-slack');
    expect(within(row).getByText('Slack')).toBeInTheDocument();
    expect(within(row).getByText('Coming soon')).toHaveClass('pill');
    expect(row).toHaveAttribute('aria-disabled', 'true');
    expect(within(row).queryAllByRole('button')).toHaveLength(0);
    expect(within(row).queryAllByRole('textbox')).toHaveLength(0);
    expect(within(row).queryAllByRole('link')).toHaveLength(0);

    await waitFor(() =>
      expect(screen.getByLabelText('PR ready by Email')).toBeEnabled(),
    );
    expect(
      screen.queryByRole('columnheader', { name: 'Slack' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText('PR ready by Slack'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText('Slack webhook URL'),
    ).not.toBeInTheDocument();
    // The Slack routes answer 404 slack_disabled now: nothing calls them.
    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).includes('/settings/slack'),
      ),
    ).toBe(false);
  });
});

// userEvent typing a full webhook URL is slow on a loaded machine: more than the default 5 s.
describe('Slack with features.slack on', { timeout: 20_000 }, () => {
  it('disables the Slack column until connected, then connects through the API', async () => {
    let slack: SlackConnectionDto = { connected: false };
    const fetchMock = mockFetch({
      'GET /api/v1/settings': () => ({ status: 200, body: settings(true) }),
      'GET /api/v1/settings/notifications': () => ({
        status: 200,
        body: PREFS,
      }),
      'GET /api/v1/settings/slack': () => ({ status: 200, body: slack }),
      'PUT /api/v1/settings/slack': () => {
        slack = CONNECTED;
        return { status: 200, body: CONNECTED };
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<Cards />);

    const box = await screen.findByLabelText('PR ready by Slack');
    await waitFor(() =>
      expect(screen.getByLabelText('PR ready by Email')).toBeEnabled(),
    );
    expect(box).toBeDisabled();
    expect(box).toHaveAttribute('title', 'Connect Slack first');

    await user.type(screen.getByLabelText('Slack webhook URL'), WEBHOOK);
    await user.click(screen.getByRole('button', { name: 'Connect Slack' }));

    expect(
      await screen.findByText('hooks.slack.com/…abc123'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('PR ready by Slack')).toBeEnabled();
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(put![1]!.body))).toEqual({ webhookUrl: WEBHOOK });
  });

  it('checks the URL locally, and shows the server message when the test message fails', async () => {
    const fetchMock = mockFetch({
      'GET /api/v1/settings': () => ({ status: 200, body: settings(true) }),
      'GET /api/v1/settings/notifications': () => ({
        status: 200,
        body: PREFS,
      }),
      'GET /api/v1/settings/slack': () => ({
        status: 200,
        body: { connected: false },
      }),
      'PUT /api/v1/settings/slack': () => ({
        status: 400,
        body: {
          error: {
            code: 'slack_webhook_failed',
            message: 'Slack didn’t accept a test message on this webhook.',
          },
        },
      }),
    });
    const user = userEvent.setup();
    renderWithProviders(<Cards />);
    const input = await screen.findByLabelText('Slack webhook URL');

    await user.type(input, 'https://example.com/hook');
    await user.click(screen.getByRole('button', { name: 'Connect Slack' }));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'https://hooks.slack.com/services/',
    );
    expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT'),
    ).toBe(false);

    await user.clear(input);
    await user.type(input, WEBHOOK);
    await user.click(screen.getByRole('button', { name: 'Connect Slack' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Slack didn’t accept a test message on this webhook.',
    );
  });

  it('disconnects through the API', async () => {
    let slack: SlackConnectionDto = CONNECTED;
    const fetchMock = mockFetch({
      'GET /api/v1/settings': () => ({ status: 200, body: settings(true) }),
      'GET /api/v1/settings/notifications': () => ({
        status: 200,
        body: PREFS,
      }),
      'GET /api/v1/settings/slack': () => ({ status: 200, body: slack }),
      'DELETE /api/v1/settings/slack': () => {
        slack = { connected: false };
        return { status: 204 };
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<Cards />);
    await user.click(await screen.findByRole('button', { name: 'Disconnect' }));
    expect(
      await screen.findByLabelText('Slack webhook URL'),
    ).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE'),
    ).toBe(true);
  });
});
