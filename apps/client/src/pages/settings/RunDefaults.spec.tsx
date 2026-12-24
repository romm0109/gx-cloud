import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockFetch, renderWithProviders } from '../../test/render';
import { RunDefaultsSection } from './RunDefaultsSection';
import { ModelsSection } from './Sections';

const SETTINGS = {
  defaultProvider: 'claude',
  models: {
    claude: { strong: 'claude-opus-5-5', light: 'claude-sonnet-5-5' },
    codex: { strong: 'gpt-6.2-sol', light: 'gpt-6-luna' },
  },
  defaultAutonomy: 'ask',
  defaultTaskApproval: false,
  timezone: null,
  features: { slack: false, codex: false },
};

type Settings = typeof SETTINGS;

/** A settings server that merges each patch like the real one (models per provider and kind). */
function settingsServer(initial: Settings) {
  let saved: Settings = structuredClone(initial);
  const fetch = mockFetch({
    'GET /api/v1/settings': () => ({ status: 200, body: saved }),
    'PATCH /api/v1/settings': (init) => {
      const { models, ...rest } = JSON.parse(String(init.body));
      saved = {
        ...saved,
        ...rest,
        models: {
          claude: { ...saved.models.claude, ...models?.claude },
          codex: { ...saved.models.codex, ...models?.codex },
        },
      };
      return { status: 200, body: saved };
    },
  });
  const patches = () =>
    fetch.mock.calls
      .filter(([, init]) => init?.method === 'PATCH')
      .map(([, init]) => JSON.parse(String(init!.body)));
  return { fetch, patches };
}

const withCodex = (s: Partial<Settings> = {}): Settings => ({
  ...SETTINGS,
  ...s,
  features: { slack: false, codex: true },
});

describe('RunDefaultsSection', () => {
  it('checks the saved level and saves a new one at once', async () => {
    let saved = { ...SETTINGS };
    const fetch = mockFetch({
      'GET /api/v1/settings': () => ({ status: 200, body: saved }),
      'PATCH /api/v1/settings': (init) => {
        saved = { ...saved, ...JSON.parse(String(init.body)) };
        return { status: 200, body: saved };
      },
    });
    renderWithProviders(<RunDefaultsSection />);
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: /Ask me/ })).toBeChecked(),
    );
    expect(screen.getByRole('radio', { name: /Decide for me/ })).not.toBeChecked();
    expect(
      screen.getByRole('checkbox', {
        name: 'Approve tasks before work starts',
      }),
    ).not.toBeChecked();
    expect(
      screen.getByText(
        'Your coding agent can override these for a single run.',
      ),
    ).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: /Decide for me/ }));
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: /Decide for me/ })).toBeChecked(),
    );
    const patch = fetch.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(patch![1]!.body))).toEqual({
      defaultAutonomy: 'decide',
    });
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
  });

  it('rolls back and shows the server message when saving fails', async () => {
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
    renderWithProviders(<RunDefaultsSection />);
    const user = userEvent.setup();
    const box = screen.getByRole('checkbox', {
      name: 'Approve tasks before work starts',
    });
    await waitFor(() => expect(box).toBeEnabled());
    await user.click(box);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Some fields are missing or invalid.',
    );
    expect(
      screen.getByRole('checkbox', {
        name: 'Approve tasks before work starts',
      }),
    ).not.toBeChecked();
  });
});

describe('RunDefaultsSection provider', () => {
  const HINT = 'New runs use this unless your coding agent asks for another one.';

  it('shows only Claude while Codex is off', async () => {
    settingsServer(SETTINGS);
    renderWithProviders(<RunDefaultsSection />);
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: 'Claude' })).toBeChecked(),
    );
    expect(screen.queryByRole('radio', { name: 'Codex' })).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Provider' })).toBeInTheDocument();
    expect(screen.getByText(HINT)).toBeInTheDocument();
  });

  it('checks Claude for a saved Codex default while Codex is off', async () => {
    settingsServer({ ...SETTINGS, defaultProvider: 'codex' });
    renderWithProviders(<RunDefaultsSection />);
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: 'Claude' })).toBeChecked(),
    );
  });

  it('saves Codex at once with Codex on', async () => {
    const { patches } = settingsServer(withCodex());
    renderWithProviders(<RunDefaultsSection />);
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: 'Claude' })).toBeChecked(),
    );
    await userEvent.setup().click(screen.getByRole('radio', { name: 'Codex' }));
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: 'Codex' })).toBeChecked(),
    );
    expect(patches()).toEqual([{ defaultProvider: 'codex' }]);
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
  });
});

describe('ModelsSection', () => {
  const group = (name: string) => screen.getByRole('group', { name });
  const STRONG_HINT =
    'Checks your PRD, plans the tasks, sets up the repo, decides escalations and runs the final tests.';

  it('shows the Claude models only while Codex is off, and saves a change at once', async () => {
    const { patches } = settingsServer(SETTINGS);
    renderWithProviders(<ModelsSection />);
    const claude = group('Claude');
    const strong = within(claude).getByLabelText('Strong model');
    const light = within(claude).getByLabelText('Light model');
    await waitFor(() => expect(strong).toBeEnabled());
    expect(screen.queryByRole('group', { name: 'Codex' })).not.toBeInTheDocument();
    expect(strong).toHaveValue('claude-opus-5-5');
    expect(light).toHaveValue('claude-sonnet-5-5');
    expect(within(strong).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Fable 5.2',
      'Opus 5.5 (default)',
      'Sonnet 5.5',
      'Haiku 5.5',
    ]);
    expect(within(light).getByRole('option', { name: 'Sonnet 5.5 (default)' })).toBeInTheDocument();
    expect(within(claude).getByText(STRONG_HINT)).toBeInTheDocument();
    expect(within(claude).getByText('Writes the code for each task.')).toBeInTheDocument();

    await userEvent.setup().selectOptions(light, 'claude-haiku-5-5');
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(patches()).toEqual([{ models: { claude: { light: 'claude-haiku-5-5' } } }]);
    expect(light).toHaveValue('claude-haiku-5-5');
    expect(strong).toHaveValue('claude-opus-5-5');
  });

  it('shows the Codex group with Codex on, first when it is the default provider', async () => {
    const { patches } = settingsServer(withCodex({ defaultProvider: 'codex' }));
    renderWithProviders(<ModelsSection />);
    await waitFor(() =>
      expect(within(group('Codex')).getByLabelText('Strong model')).toBeEnabled(),
    );
    const headings = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(headings).toEqual(['Codex', 'Claude']);
    const strong = within(group('Codex')).getByLabelText('Strong model');
    expect(strong).toHaveValue('gpt-6.2-sol');
    expect(within(strong).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'GPT-6.2 Astra',
      'GPT-6.2 Sol (default)',
      'GPT-6 Luna',
    ]);
    expect(within(group('Codex')).getByLabelText('Light model')).toHaveValue('gpt-6-luna');

    await userEvent.setup().selectOptions(strong, 'gpt-6.2-astra');
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(patches()).toEqual([{ models: { codex: { strong: 'gpt-6.2-astra' } } }]);
    expect(strong).toHaveValue('gpt-6.2-astra');
  });

  it('puts Claude first when it is the default provider', async () => {
    settingsServer(withCodex());
    renderWithProviders(<ModelsSection />);
    await waitFor(() =>
      expect(within(group('Claude')).getByLabelText('Strong model')).toBeEnabled(),
    );
    expect(
      screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent),
    ).toEqual(['Claude', 'Codex']);
  });
});
