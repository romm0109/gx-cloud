import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockFetch, renderWithProviders } from '../../test/render';
import { AiAccessSection } from './Sections';

const KEY = 'sk-ant-api03-AbCdEfGhIjKlMnOp_a9F2';
const SAVED = {
  hint: 'sk-ant-…a9F2',
  status: 'valid',
  addedAt: '2026-11-02T10:00:00.000Z',
  updatedAt: '2026-11-02T10:00:00.000Z',
};

const NO_KEYS = {
  anthropic: null,
  openai: null,
  defaultAccessMode: { claude: 'subscription', codex: 'subscription' },
};

describe('AiAccessSection › Claude', () => {
  it('without a key: says runs use the subscription, adds a key through the API and clears the input', async () => {
    let saved: typeof SAVED | null = null;
    const fetch = mockFetch({
      'GET /api/v1/credentials': () => ({
        status: 200,
        body: {
          anthropic: saved,
          openai: null,
          defaultAccessMode: {
            claude: saved ? 'api_key' : 'subscription',
            codex: 'subscription',
          },
        },
      }),
      'PUT /api/v1/credentials/anthropic': () => {
        saved = SAVED;
        return { status: 200, body: SAVED };
      },
    });
    renderWithProviders(<AiAccessSection />);
    expect(
      await screen.findByText(/Not set · runs use your Claude subscription/),
    ).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add key' }));
    await user.type(screen.getByLabelText('Anthropic API key'), KEY);
    await user.click(screen.getByRole('button', { name: 'Save key' }));

    expect(await screen.findByText('sk-ant-…a9F2')).toBeInTheDocument();
    expect(screen.getByText(/added 2 Nov/)).toBeInTheDocument();
    expect(screen.getByText('Key added.')).toBeInTheDocument();
    const put = fetch.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(put![1]!.body))).toEqual({ apiKey: KEY });
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it('checks the format locally without calling the API', async () => {
    const fetch = mockFetch({
      'GET /api/v1/credentials': () => ({
        status: 200,
        body: NO_KEYS,
      }),
    });
    renderWithProviders(<AiAccessSection />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Add key' }));
    await user.type(screen.getByLabelText('Anthropic API key'), 'not-a-key');
    await user.click(screen.getByRole('button', { name: 'Save key' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'It starts with sk-ant-.',
    );
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(
      false,
    );
  });

  it('shows the server’s message when Anthropic rejects the key, and clears the input', async () => {
    mockFetch({
      'GET /api/v1/credentials': () => ({
        status: 200,
        body: NO_KEYS,
      }),
      'PUT /api/v1/credentials/anthropic': () => ({
        status: 400,
        body: {
          error: {
            code: 'anthropic_key_rejected',
            message:
              'Anthropic rejected this key. Check it in the Anthropic Console and paste it again.',
          },
        },
      }),
    });
    renderWithProviders(<AiAccessSection />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Add key' }));
    await user.type(screen.getByLabelText('Anthropic API key'), KEY);
    await user.click(screen.getByRole('button', { name: 'Save key' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Anthropic rejected this key. Check it in the Anthropic Console',
    );
    expect(screen.getByLabelText('Anthropic API key')).toHaveValue('');
  });

  it('shows a key Anthropic rejected during a run', async () => {
    mockFetch({
      'GET /api/v1/credentials': () => ({
        status: 200,
        body: {
          ...NO_KEYS,
          anthropic: { ...SAVED, status: 'invalid' },
        },
      }),
    });
    renderWithProviders(<AiAccessSection />);
    expect(
      await screen.findByText(
        'Anthropic rejected this key during a run. Replace it, or delete it to use your subscription.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Replace' })).toBeInTheDocument();
  });

  it('deletes the key after the confirm step', async () => {
    let saved: typeof SAVED | null = SAVED;
    const fetch = mockFetch({
      'GET /api/v1/credentials': () => ({
        status: 200,
        body: {
          anthropic: saved,
          openai: null,
          defaultAccessMode: {
            claude: saved ? 'api_key' : 'subscription',
            codex: 'subscription',
          },
        },
      }),
      'DELETE /api/v1/credentials/anthropic': () => {
        saved = null;
        return { status: 204 };
      },
    });
    renderWithProviders(<AiAccessSection />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(
      false,
    );
    expect(
      screen.getByText('Delete the key? Runs switch to your subscription.'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Delete key' }));
    await waitFor(() =>
      expect(
        screen.getByText(/Not set · runs use your Claude subscription/),
      ).toBeInTheDocument(),
    );
    expect(screen.getByText('Key deleted.')).toBeInTheDocument();
  });
});

const OPENAI_KEY = 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWx_9F2z';
const OPENAI_SAVED = { ...SAVED, hint: 'sk-…9F2z' };
const settings = (codex: boolean) => () => ({
  status: 200,
  body: { features: { codex, slack: false } },
});

describe('AiAccessSection › Codex', () => {
  const codexCard = async () =>
    within(await screen.findByRole('group', { name: 'Codex' }));

  it('is hidden while features.codex is off', async () => {
    mockFetch({
      'GET /api/v1/credentials': () => ({ status: 200, body: NO_KEYS }),
      'GET /api/v1/settings': settings(false),
    });
    renderWithProviders(<AiAccessSection />);
    expect(
      await screen.findByRole('group', { name: 'Claude' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'AI access' })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getAllByText('Signs in for each run')).toHaveLength(1),
    );
    expect(screen.queryByRole('group', { name: 'Codex' })).toBeNull();
    expect(screen.queryByText('OpenAI API key')).toBeNull();
  });

  it('adds an OpenAI key, shows the hint and the API-key access mode', async () => {
    let saved: typeof OPENAI_SAVED | null = null;
    const fetch = mockFetch({
      'GET /api/v1/credentials': () => ({
        status: 200,
        body: {
          ...NO_KEYS,
          openai: saved,
          defaultAccessMode: {
            claude: 'subscription',
            codex: saved ? 'api_key' : 'subscription',
          },
        },
      }),
      'GET /api/v1/settings': settings(true),
      'PUT /api/v1/credentials/openai': () => {
        saved = OPENAI_SAVED;
        return { status: 200, body: OPENAI_SAVED };
      },
    });
    renderWithProviders(<AiAccessSection />);
    const card = await codexCard();
    expect(card.getByText('Signs in for each run')).toBeInTheDocument();
    expect(
      card.getByText(
        'No key? Codex runs ask you to sign in with your ChatGPT account for each run.',
      ),
    ).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(card.getByRole('button', { name: 'Add key' }));
    await user.type(card.getByLabelText('OpenAI API key'), OPENAI_KEY);
    await user.click(card.getByRole('button', { name: 'Save key' }));

    expect(await card.findByText('sk-…9F2z')).toBeInTheDocument();
    expect(card.getByText('Uses your API key')).toBeInTheDocument();
    expect(card.getByText('Key added.')).toBeInTheDocument();
    const put = fetch.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(String(put![0])).toContain('/api/v1/credentials/openai');
    expect(JSON.parse(String(put![1]!.body))).toEqual({ apiKey: OPENAI_KEY });
    expect(document.body.innerHTML).not.toContain(OPENAI_KEY);
    // The Claude card didn't change.
    const claude = within(screen.getByRole('group', { name: 'Claude' }));
    expect(claude.getByText('Signs in for each run')).toBeInTheDocument();
  });

  it('checks the format locally: an Anthropic key is not an OpenAI key', async () => {
    const fetch = mockFetch({
      'GET /api/v1/credentials': () => ({ status: 200, body: NO_KEYS }),
      'GET /api/v1/settings': settings(true),
    });
    renderWithProviders(<AiAccessSection />);
    const card = await codexCard();
    const user = userEvent.setup();
    await user.click(await card.findByRole('button', { name: 'Add key' }));
    await user.type(card.getByLabelText('OpenAI API key'), KEY);
    await user.click(card.getByRole('button', { name: 'Save key' }));
    expect(await card.findByRole('alert')).toHaveTextContent(
      'That doesn’t look like an OpenAI API key. It starts with sk-.',
    );
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(
      false,
    );
  });

  it('shows the server’s message when OpenAI rejects the key, and saves nothing', async () => {
    mockFetch({
      'GET /api/v1/credentials': () => ({ status: 200, body: NO_KEYS }),
      'GET /api/v1/settings': settings(true),
      'PUT /api/v1/credentials/openai': () => ({
        status: 400,
        body: {
          error: {
            code: 'invalid_key',
            message: 'OpenAI didn’t accept this key.',
          },
        },
      }),
    });
    renderWithProviders(<AiAccessSection />);
    const card = await codexCard();
    const user = userEvent.setup();
    await user.click(await card.findByRole('button', { name: 'Add key' }));
    await user.type(card.getByLabelText('OpenAI API key'), OPENAI_KEY);
    await user.click(card.getByRole('button', { name: 'Save key' }));
    expect(await card.findByRole('alert')).toHaveTextContent(
      'OpenAI didn’t accept this key.',
    );
    expect(card.getByLabelText('OpenAI API key')).toHaveValue('');
    expect(
      card.getByText('Not set · Codex runs sign in with your ChatGPT account'),
    ).toBeInTheDocument();
    expect(card.getByText('Signs in for each run')).toBeInTheDocument();
  });

  it('deletes the OpenAI key after the confirm step and keeps the Anthropic one', async () => {
    let saved: typeof OPENAI_SAVED | null = OPENAI_SAVED;
    const fetch = mockFetch({
      'GET /api/v1/credentials': () => ({
        status: 200,
        body: {
          anthropic: SAVED,
          openai: saved,
          defaultAccessMode: {
            claude: 'api_key',
            codex: saved ? 'api_key' : 'subscription',
          },
        },
      }),
      'GET /api/v1/settings': settings(true),
      'DELETE /api/v1/credentials/openai': () => {
        saved = null;
        return { status: 204 };
      },
    });
    renderWithProviders(<AiAccessSection />);
    const card = await codexCard();
    const user = userEvent.setup();
    await user.click(await card.findByRole('button', { name: 'Delete' }));
    expect(
      card.getByText('Delete the key? Codex runs switch to signing in.'),
    ).toBeInTheDocument();
    await user.click(card.getByRole('button', { name: 'Delete key' }));
    await waitFor(() =>
      expect(
        card.getByText('Not set · Codex runs sign in with your ChatGPT account'),
      ).toBeInTheDocument(),
    );
    expect(card.getByText('Key deleted.')).toBeInTheDocument();
    expect(card.getByText('Signs in for each run')).toBeInTheDocument();
    const del = fetch.mock.calls.filter(([, init]) => init?.method === 'DELETE');
    expect(del).toHaveLength(1);
    expect(String(del[0]![0])).toContain('/api/v1/credentials/openai');
    const claude = within(screen.getByRole('group', { name: 'Claude' }));
    expect(claude.getByText('sk-ant-…a9F2')).toBeInTheDocument();
    expect(claude.getByText('Uses your API key')).toBeInTheDocument();
  });
});
