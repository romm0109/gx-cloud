import type { OnboardingDto } from '@graph-execution-cloud/contracts';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { mockFetch, renderWithProviders } from '../test/render';
import { HomeRedirect } from './HomeRedirect';
import { OnboardingPage } from './Onboarding';
import * as serverInfo from '../api/server-info';

const NOTHING: OnboardingDto = {
  github: {
    connected: false,
    login: null,
    revoked: false,
    repos: [],
    repoCount: 0,
  },
  apiKeys: { count: 0 },
  agentConnected: false,
  claudeAccess: null,
  done: false,
};

const READY_FOR_AGENT: OnboardingDto = {
  ...NOTHING,
  github: {
    connected: true,
    login: 'octo-dev',
    revoked: false,
    repos: ['acme/api'],
    repoCount: 1,
  },
  apiKeys: { count: 1 },
  done: true,
};

const progress = () =>
  screen.getByRole('progressbar', { name: 'Required steps done' });

const step = (n: number) =>
  screen.getByRole('listitem', { name: new RegExp(`Step ${n}:`) });

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('OnboardingPage', () => {
  it('nothing done: step 1 links to the GitHub connect URL', async () => {
    mockFetch({
      'GET /api/v1/onboarding': () => ({ status: 200, body: NOTHING }),
      'GET /api/v1/credentials': () => ({
        status: 200,
        body: {
          anthropic: null,
          openai: null,
          defaultAccessMode: { claude: 'subscription', codex: 'subscription' },
        },
      }),
    });
    renderWithProviders(<OnboardingPage />);
    const link = await screen.findByRole('link', { name: 'Connect GitHub' });
    expect(link).toHaveAttribute(
      'href',
      '/api/v1/github/connect?returnTo=onboarding',
    );
    expect(
      screen.getByText(/We only push to each run's own branch/),
    ).toBeInTheDocument();
    expect(screen.getByText(/2 required steps/)).toBeInTheDocument();
    expect(screen.getByText('0 of 2 done')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', {
        level: 1,
        name: 'Two steps to your first run.',
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('region', {
        name: "You're ready. Start your first run.",
      }),
    ).not.toHaveClass('sc-cta');
    expect(progress()).toHaveAttribute('aria-valuetext', '0/2');
    expect(within(step(3)).getByText('· Optional')).toBeInTheDocument();
    expect(within(step(4)).getByText('· Optional')).toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: /Go to Runs/ }),
    ).not.toBeInTheDocument();
  });

  it('GitHub and a key are enough: no agent connected, the user reaches /runs', async () => {
    mockFetch({
      'GET /api/v1/onboarding': () => ({ status: 200, body: READY_FOR_AGENT }),
      'GET /api/v1/credentials': () => ({
        status: 200,
        body: {
          anthropic: null,
          openai: null,
          defaultAccessMode: { claude: 'subscription', codex: 'subscription' },
        },
      }),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        { path: '/', element: <HomeRedirect /> },
        { path: '/onboarding', element: <OnboardingPage /> },
        { path: '/runs', element: <h1>Runs page</h1> },
      ],
      { initialEntries: ['/onboarding'] },
    );
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const user = userEvent.setup();

    expect(await screen.findByText('acme/api')).toBeInTheDocument();
    expect(screen.getByText('2 of 2 done')).toBeInTheDocument();
    expect(progress()).toHaveAttribute('aria-valuenow', '2');
    expect(progress()).toHaveAttribute('aria-valuemax', '2');
    expect(within(step(3)).getByText('· Optional')).toBeInTheDocument();
    expect(
      within(step(3)).getByRole('heading', { name: 'Add the MCP server' }),
    ).toBeInTheDocument();
    expect(
      within(step(3)).getByRole('heading', { name: 'Install the PRD skill' }),
    ).toBeInTheDocument();
    expect(within(step(4)).getByText('· Optional')).toBeInTheDocument();
    expect(screen.getByText('Required steps done')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', {
        level: 1,
        name: 'Two steps to your first run.',
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('region', {
        name: "You're ready. Start your first run.",
      }),
    ).toHaveClass('sc-cta');

    await user.click(screen.getByRole('link', { name: /Go to Runs/ }));
    expect(
      await screen.findByRole('heading', { name: 'Runs page' }),
    ).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/runs');

    // Coming back to `/` later lands on the runs list too.
    await act(() => router.navigate('/'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/runs'));
  });

  it('an agent that signed in needs no key: both required steps are done', async () => {
    mockFetch({
      'GET /api/v1/onboarding': () => ({
        status: 200,
        body: {
          ...READY_FOR_AGENT,
          apiKeys: { count: 0 },
          agentConnected: true,
        },
      }),
      'GET /api/v1/credentials': () => ({
        status: 200,
        body: {
          anthropic: null,
          openai: null,
          defaultAccessMode: { claude: 'subscription', codex: 'subscription' },
        },
      }),
    });
    renderWithProviders(<OnboardingPage />);

    expect(await screen.findByText('2 of 2 done')).toBeInTheDocument();
    expect(within(step(2)).getByText('· Not needed')).toBeInTheDocument();
    expect(
      within(step(2)).getByRole('button', { name: 'Create API key' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: /Go to Runs/ }),
    ).toBeInTheDocument();
  });

  it('polls after "Check connection" and marks step 3 done once the agent calls us', async () => {
    let state = READY_FOR_AGENT;
    const fetchMock = mockFetch({
      'GET /api/v1/onboarding': () => ({ status: 200, body: state }),
      'GET /api/v1/credentials': () => ({
        status: 200,
        body: {
          anthropic: null,
          openai: null,
          defaultAccessMode: { claude: 'subscription', codex: 'subscription' },
        },
      }),
    });
    const onboardingCalls = () =>
      fetchMock.mock.calls.filter(([url]) =>
        String(url).includes('/api/v1/onboarding'),
      ).length;
    const user = userEvent.setup();
    renderWithProviders(<OnboardingPage />);

    expect(await screen.findByText('acme/api')).toBeInTheDocument();
    expect(screen.getByText(/You have 1 key\./)).toBeInTheDocument();
    expect(screen.getByText('2 of 2 done')).toBeInTheDocument();
    expect(within(step(3)).queryByText('· Done')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Check connection' }));
    expect(screen.getByText(/It calls our whoami tool/)).toBeInTheDocument();
    const before = onboardingCalls();

    state = { ...READY_FOR_AGENT, agentConnected: true };
    await waitFor(
      () => expect(within(step(3)).getByText('· Done')).toBeInTheDocument(),
      { timeout: 5000 },
    );
    expect(onboardingCalls()).toBeGreaterThan(before);
    expect(screen.getByText('Your agent is connected.')).toBeInTheDocument();
    expect(screen.getByText('2 of 2 done')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Skip for now' }));
    expect(localStorage.getItem('gx.onboarding.claude')).toBe('skipped');
    expect(within(step(4)).getByText(/Skipped/)).toBeInTheDocument();
    expect(
      screen.getByText('Build docs/prd/export.md in acme/api with gx Cloud.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Go to Runs/ })).toHaveAttribute(
      'href',
      '/runs',
    );
    await act(async () => {});
  }, 10000);

  it('creates a key once and fills it into the snippet', async () => {
    let state: OnboardingDto = { ...NOTHING, github: READY_FOR_AGENT.github };
    mockFetch({
      'GET /api/v1/onboarding': () => ({ status: 200, body: state }),
      'GET /api/v1/credentials': () => ({
        status: 200,
        body: {
          anthropic: null,
          openai: null,
          defaultAccessMode: { claude: 'subscription', codex: 'subscription' },
        },
      }),
      'POST /api/v1/api-keys': (init) => {
        expect(JSON.parse(String(init.body))).toEqual({
          name: 'Onboarding key',
          expiresIn: 'never',
        });
        state = { ...state, apiKeys: { count: 1 }, done: true };
        return {
          status: 201,
          body: {
            key: 'gx_abcdefghijklmnop',
            apiKey: {
              id: 'key_1',
              name: 'Onboarding key',
              prefix: 'gx_abcd',
              createdAt: '',
              lastUsedAt: null,
              expiresAt: null,
              expired: false,
            },
          },
        };
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<OnboardingPage />);
    await user.click(
      await screen.findByRole('button', { name: /Create API key/ }),
    );
    expect(await screen.findByText(/Copy this key now/)).toBeInTheDocument();
    expect(screen.getByLabelText('API key', { selector: 'input' })).toHaveValue(
      'gx_abcdefghijklmnop',
    );
    expect(
      screen.getByLabelText('Claude Code MCP server snippet'),
    ).toHaveTextContent('Bearer gx_abcdefghijklmnop');
    expect(within(step(2)).getByText('· Done')).toBeInTheDocument();
  });

  it('shows the server error when saving an Anthropic key fails, and clears the input', async () => {
    mockFetch({
      'GET /api/v1/onboarding': () => ({ status: 200, body: READY_FOR_AGENT }),
      'GET /api/v1/credentials': () => ({
        status: 200,
        body: {
          anthropic: null,
          openai: null,
          defaultAccessMode: { claude: 'subscription', codex: 'subscription' },
        },
      }),
      'PUT /api/v1/credentials/anthropic': () => ({
        status: 400,
        body: {
          error: {
            code: 'anthropic_key_rejected',
            message: 'Anthropic rejected this key.',
          },
        },
      }),
    });
    const user = userEvent.setup();
    renderWithProviders(<OnboardingPage />);
    await user.click(
      await screen.findByRole('radio', { name: /Anthropic API key/ }),
    );
    const input = screen.getByLabelText('Anthropic API key', {
      selector: 'input',
    });
    await user.type(input, 'sk-ant-api03-abcdefghijklmnopqrst');
    await user.click(screen.getByRole('button', { name: 'Save key' }));
    expect(
      await screen.findByText('Anthropic rejected this key.'),
    ).toBeInTheDocument();
    expect(input).toHaveValue('');
  });

  it('asks only for a key when the server has its own model, in any format', async () => {
    const own = vi.spyOn(serverInfo, 'ownModel').mockReturnValue('local-model');
    const saved = vi.fn(() => ({
      status: 200,
      body: { hint: '…1234', status: 'valid', addedAt: '', updatedAt: '' },
    }));
    mockFetch({
      'GET /api/v1/onboarding': () => ({ status: 200, body: READY_FOR_AGENT }),
      'GET /api/v1/credentials': () => ({
        status: 200,
        body: {
          anthropic: null,
          openai: null,
          defaultAccessMode: { claude: 'subscription', codex: 'subscription' },
        },
      }),
      'PUT /api/v1/credentials/anthropic': saved,
    });
    const user = userEvent.setup();
    renderWithProviders(<OnboardingPage />);
    await user.type(
      await screen.findByLabelText('Key for local-model'),
      'team-key-1234',
    );
    expect(screen.queryByRole('radio')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(saved).toHaveBeenCalled());
    own.mockRestore();
  });
});
