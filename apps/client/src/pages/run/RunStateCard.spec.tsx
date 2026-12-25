import { fireEvent, screen } from '@testing-library/react';
import { vi } from 'vitest';
import type { Run, Task } from '../../data/types';
import { formatResetTime } from '../../data/status';
import { mockFetch, renderWithProviders } from '../../test/render';
import { RunStateCard } from './RunStateCard';

const RUN_ID = 'run_0192f0000000700000000000000000d4';

const task = (id: number, state: Task['state']): Task => ({
  id,
  title: `Task ${id}`,
  state,
  deps: [],
  provider: 'claude',
  activity: '',
  summary: '',
});

const run = (status: Run['status']): Run => ({
  id: RUN_ID,
  title: 'Add audit log',
  status,
  repos: [{ name: 'acme/api', base: 'main' }],
  branch: `gx/${RUN_ID}`,
  autonomy: 'ask',
  subscription: false,
  startedAt: 'Today, 09:41',
  compute: { usedMin: 10, counting: false },
  tasks: [task(1, 'merged'), task(2, 'dropped')],
  decisions: [],
  prs: [],
  questionIds: [],
  end: {
    reason: 'user_cancelled',
    detail: 'You cancelled this run.',
    notDone: [],
    dropped: [],
  },
});

describe('an ended run offers no way back', () => {
  it.each(['cancelled', 'failed', 'partial'] as const)(
    'a %s run has no Continue and no Retry button',
    (status) => {
      renderWithProviders(<RunStateCard run={run(status)} />);
      expect(screen.queryByRole('button', { name: /continue/i })).toBeNull();
      expect(screen.queryByRole('button', { name: /^retry/i })).toBeNull();
    },
  );
});

describe('Resume run on a cancelled run', () => {
  const DAY = 24 * 3600_000;
  const cancelled = (resumableUntil?: string): Run => ({
    ...run('cancelled'),
    ...(resumableUntil ? { resumableUntil } : {}),
  });

  it('shows Resume run with "Available until" while resumableUntil is in the future', () => {
    const until = new Date(Date.now() + 6 * DAY).toISOString();
    renderWithProviders(<RunStateCard run={cancelled(until)} />);
    expect(screen.getByRole('button', { name: 'Resume run' })).toBeTruthy();
    expect(screen.getByText('Pick up where it stopped. Free.')).toBeTruthy();
    const date = new Date(until).toLocaleDateString(undefined, {
      dateStyle: 'medium',
    });
    expect(screen.getByText(`Available until ${date}`)).toBeTruthy();
  });

  it('has no Resume run button when resumableUntil is null', () => {
    renderWithProviders(<RunStateCard run={cancelled()} />);
    expect(screen.queryByRole('button', { name: 'Resume run' })).toBeNull();
    expect(screen.queryByText(/Available until/)).toBeNull();
  });

  it('has no Resume run button once resumableUntil is past', () => {
    renderWithProviders(
      <RunStateCard
        run={cancelled(new Date(Date.now() - 60_000).toISOString())}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Resume run' })).toBeNull();
  });

  /** The resume route, refused with `refusal`. */
  const refusingRoute = (refusal: {
    status: number;
    code: string;
    message: string;
  }) => {
    mockFetch({
      [`POST /api/v1/runs/${RUN_ID}/resume`]: () => ({
        status: refusal.status,
        body: { error: { code: refusal.code, message: refusal.message } },
      }),
    });
  };
  const until = () => new Date(Date.now() + 6 * DAY).toISOString();

  it.each([
    [403, 'github_not_connected', 'Connect GitHub first.', 'Connect GitHub', '/settings#github'],
    [403, 'github_revoked', 'GitHub access was revoked.', 'Reconnect GitHub', '/settings#github'],
    [400, 'claude_access_missing', 'Add your Anthropic API key.', 'Add the API key', '/settings#ai-access'],
    [400, 'codex_access_missing', 'Add your OpenAI API key.', 'Add the API key', '/settings#ai-access'],
  ])('%s %s shows its message and links to where to fix it', async (status, code, message, link, to) => {
    refusingRoute({ status, code, message });
    renderWithProviders(<RunStateCard run={cancelled(until())} />);
    fireEvent.click(screen.getByRole('button', { name: 'Resume run' }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.getByRole('link', { name: link }).getAttribute('href')).toBe(to);
    // The run can still be resumed after that.
    expect(screen.getByRole('button', { name: 'Resume run' })).toBeTruthy();
  });
});

describe('compute on the state cards', () => {
  it('a paused run says where compute stopped, with no limit', () => {
    renderWithProviders(
      <RunStateCard
        run={{
          ...run('running'),
          paused: true,
          compute: { usedMin: 72, counting: false },
        }}
      />,
    );
    const stopped = screen.getByText(/Compute stopped at/);
    expect(stopped).toHaveTextContent(/^Compute stopped at 1 h 12 min$/);
    expect(stopped.textContent).not.toMatch(/\bof\b/);
  });

  it("a partial run that ran out of hours says so, with this run's compute and no limit", () => {
    renderWithProviders(
      <RunStateCard
        run={{
          ...run('partial'),
          end: {
            reason: 'compute_limit',
            detail: null,
            notDone: [2],
            dropped: [],
          },
        }}
      />,
    );
    expect(
      screen.getByText('Partly done · out of hours for today'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/compute limit/i)).toBeNull();
    expect(screen.getByText('This run: 10 min')).toBeInTheDocument();
    expect(screen.queryByRole('meter')).toBeNull();
  });

  it("a sample partial run that ran out of hours says today's hours ran out", () => {
    const { end: _end, ...rest } = run('partial');
    renderWithProviders(
      <RunStateCard
        run={{
          ...rest,
          tasks: [task(1, 'merged'), task(2, 'not_done')],
          partial: { reason: 'compute', detail: '' },
        }}
      />,
    );
    expect(
      screen.getByText('Partly done · out of hours for today'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Today's working hours ran out\./),
    ).toBeInTheDocument();
    expect(screen.getByText('This run: 10 min')).toBeInTheDocument();
  });
});

describe('waiting for the AI provider', () => {
  const waiting = (aiResetsAt: string | null): Run => ({
    ...run('running'),
    end: undefined,
    waitingForAiSince: new Date().toISOString(),
    aiResetsAt,
  });

  it('says when the usage resets and that compute is not counting', () => {
    const at = new Date(Date.now() + 2 * 3600_000).toISOString();
    renderWithProviders(<RunStateCard run={waiting(at)} />);
    expect(
      screen.getByRole('heading', { name: 'Waiting for the AI provider' }),
    ).toBeTruthy();
    expect(
      screen.getAllByText('Waiting for the AI provider').length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      screen.getByText(
        `Your AI usage resets at ${formatResetTime(at)}. The run continues by itself.`,
      ),
    ).toBeTruthy();
    expect(screen.getByText(/Compute isn't counting/)).toBeTruthy();
  });

  it('says the provider is not answering when the reset time is unknown', () => {
    renderWithProviders(<RunStateCard run={waiting(null)} />);
    expect(
      screen.getByText(
        "The AI provider isn't answering. The run continues when it does.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/usage resets/)).toBeNull();
  });

  it('is not shown when waitingForAiSince is null', () => {
    renderWithProviders(
      <RunStateCard run={{ ...waiting(null), waitingForAiSince: null }} />,
    );
    expect(screen.queryByText('Waiting for the AI provider')).toBeNull();
  });

  it('is not shown on an ended run', () => {
    renderWithProviders(
      <RunStateCard
        run={{
          ...run('cancelled'),
          waitingForAiSince: new Date().toISOString(),
        }}
      />,
    );
    expect(screen.queryByText('Waiting for the AI provider')).toBeNull();
  });
});

describe('an ai_unavailable end', () => {
  const DAY = 24 * 3600_000;
  const DETAIL =
    'The AI provider stayed unavailable, so the run stopped. Resume it when it is back.';
  const ended = (aiResetsAt: string | null): Run => ({
    ...run('cancelled'),
    end: {
      reason: 'ai_unavailable',
      detail: DETAIL,
      notDone: [],
      dropped: [],
    },
    resumableUntil: new Date(Date.now() + 6 * DAY).toISOString(),
    aiResetsAt,
  });
  const resumeRoute = () => {
    const fetch = mockFetch({
      [`POST /api/v1/runs/${RUN_ID}/resume`]: () => ({
        status: 200,
        body: { run: {} },
      }),
    });
    const calls = () =>
      fetch.mock.calls.filter(([url]) => String(url).endsWith('/resume'));
    return calls;
  };

  it('shows the detail and the Resume run button', () => {
    renderWithProviders(<RunStateCard run={ended(null)} />);
    expect(screen.getByText(DETAIL)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resume run' })).toBeTruthy();
  });

  it('asks first while the usage reset is ahead, and resumes only after confirming', async () => {
    const calls = resumeRoute();
    const at = new Date(Date.now() + 3 * 3600_000).toISOString();
    renderWithProviders(<RunStateCard run={ended(at)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Resume run' }));
    expect(
      screen.getByText(
        `Your usage resets at ${formatResetTime(at)}. Resuming before that will wait again.`,
      ),
    ).toBeTruthy();
    expect(calls()).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(calls()).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Resume run' }));
    fireEvent.click(screen.getByRole('button', { name: 'Resume anyway' }));
    await vi.waitFor(() => expect(calls()).toHaveLength(1));
  });

  it('resumes at once once the usage reset is past', async () => {
    const calls = resumeRoute();
    renderWithProviders(
      <RunStateCard run={ended(new Date(Date.now() - 60_000).toISOString())} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Resume run' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await vi.waitFor(() => expect(calls()).toHaveLength(1));
  });
});

describe('a queued run', () => {
  const queued = (queuePosition: number | null): Run => ({
    ...run('queued'),
    tasks: [],
    end: undefined,
    queuePosition,
  });

  it('shows Queued and how many runs are ahead of it', () => {
    renderWithProviders(<RunStateCard run={queued(2)} />);
    expect(screen.getByRole('heading', { name: 'Queued' })).toBeTruthy();
    expect(screen.getAllByText('Queued').length).toBeGreaterThanOrEqual(2);
    expect(
      screen.getByText('Waiting for a free sandbox: 1 ahead of you'),
    ).toBeTruthy();
  });

  it('says 0 ahead of you when it is next', () => {
    renderWithProviders(<RunStateCard run={queued(1)} />);
    expect(
      screen.getByText('Waiting for a free sandbox: 0 ahead of you'),
    ).toBeTruthy();
  });

  it('says it waits for a free sandbox when its place is unknown', () => {
    renderWithProviders(<RunStateCard run={queued(null)} />);
    expect(screen.getByText('Waiting for a free sandbox')).toBeTruthy();
  });
});
