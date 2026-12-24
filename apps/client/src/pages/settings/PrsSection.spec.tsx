import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockFetch, renderWithProviders } from '../../test/render';
import { PrsSection } from './PrsSection';

const SETTINGS = {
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
  features: { slack: false, codex: false },
};

type Settings = typeof SETTINGS;

function settingsServer(initial: Settings) {
  let saved: Settings = structuredClone(initial);
  const fetch = mockFetch({
    'GET /api/v1/settings': () => ({ status: 200, body: saved }),
    'PATCH /api/v1/settings': (init) => {
      saved = { ...saved, ...JSON.parse(String(init.body)) };
      return { status: 200, body: saved };
    },
  });
  const patches = () =>
    fetch.mock.calls
      .filter(([, init]) => init?.method === 'PATCH')
      .map(([, init]) => JSON.parse(String(init!.body)));
  return { fetch, patches };
}

const SWITCH = 'Split features into stacked PRs';
const BIGGER_HINT = 'One PR per feature; split only when parts are really separate.';
const SMALLER_HINT = 'Split into more, smaller PRs that are quicker to review.';

const theSwitch = () => screen.getByRole('switch', { name: SWITCH });

describe('prs-section', () => {
  it('shows the switch on and the PR size radios with their hints', async () => {
    settingsServer(SETTINGS);
    renderWithProviders(<PrsSection />);
    expect(screen.getByRole('heading', { name: 'PRs' })).toBeInTheDocument();
    await waitFor(() => expect(theSwitch()).toBeEnabled());
    expect(theSwitch()).toBeChecked();
    expect(theSwitch()).toHaveAttribute('aria-checked', 'true');
    const group = screen.getByRole('group', { name: 'PR size' });
    expect(within(group).getByRole('radio', { name: /Bigger PRs/ })).toBeChecked();
    expect(within(group).getByRole('radio', { name: /Smaller PRs/ })).not.toBeChecked();
    expect(within(group).getByText(BIGGER_HINT)).toBeInTheDocument();
    expect(within(group).getByText(SMALLER_HINT)).toBeInTheDocument();
    expect(
      screen.getByText('Your coding agent can override these for a single run.'),
    ).toBeInTheDocument();
  });

  it('turning the switch off saves slicePrs only and hides the radios; on again keeps the choice', async () => {
    const { patches } = settingsServer(SETTINGS);
    renderWithProviders(<PrsSection />);
    await waitFor(() => expect(theSwitch()).toBeEnabled());
    const user = userEvent.setup();

    await user.click(theSwitch());
    await waitFor(() => expect(theSwitch()).not.toBeChecked());
    expect(theSwitch()).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByRole('group', { name: 'PR size' })).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(patches()).toEqual([{ slicePrs: false }]);

    await user.click(theSwitch());
    await waitFor(() => expect(theSwitch()).toBeChecked());
    expect(screen.getByRole('radio', { name: /Bigger PRs/ })).toBeChecked();
    expect(patches()).toEqual([{ slicePrs: false }, { slicePrs: true }]);
  });

  it('saves Smaller PRs when picked', async () => {
    const { patches } = settingsServer(SETTINGS);
    renderWithProviders(<PrsSection />);
    await waitFor(() => expect(theSwitch()).toBeEnabled());
    await userEvent.setup().click(screen.getByRole('radio', { name: /Smaller PRs/ }));
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: /Smaller PRs/ })).toBeChecked(),
    );
    expect(screen.getByRole('radio', { name: /Bigger PRs/ })).not.toBeChecked();
    expect(patches()).toEqual([{ prSize: 'smaller' }]);
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
  });

  it('shows the server message and keeps the stored value when saving fails', async () => {
    mockFetch({
      'GET /api/v1/settings': () => ({ status: 200, body: SETTINGS }),
      'PATCH /api/v1/settings': () => ({
        status: 400,
        body: {
          error: {
            code: 'invalid_request',
            message: 'Some fields are missing or invalid.',
          },
        },
      }),
    });
    renderWithProviders(<PrsSection />);
    await waitFor(() => expect(theSwitch()).toBeEnabled());
    await userEvent.setup().click(theSwitch());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Some fields are missing or invalid.',
    );
    expect(theSwitch()).toBeChecked();
    expect(theSwitch()).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: /Bigger PRs/ })).toBeChecked();
  });

  it('renders no radio group while slicePrs is off', async () => {
    settingsServer({ ...SETTINGS, slicePrs: false });
    renderWithProviders(<PrsSection />);
    await waitFor(() => expect(theSwitch()).toBeEnabled());
    expect(theSwitch()).not.toBeChecked();
    expect(screen.queryByRole('group', { name: 'PR size' })).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
  });
});
