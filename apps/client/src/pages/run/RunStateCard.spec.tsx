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
    refunded: false,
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

  /** The resume route: refused with `refusal` until a body with `acceptLowHours: true`. */
  const refusingRoute = (refusal: {
    status: number;
    code: string;
    message: string;
  }) => {
    const bodies: (string | undefined)[] = [];
    mockFetch({
      [`POST /api/v1/runs/${RUN_ID}/resume`]: (init) => {
        const body = typeof init.body === 'string' ? init.body : undefined;
        bodies.push(body);
        return body && JSON.parse(body).acceptLowHours === true
          ? { status: 200, body: { run: {} } }
          : {
              status: refusal.status,
              body: { error: { code: refusal.code, message: refusal.message } },
            };
      },
    });
    return bodies;
  };
  const until = () => new Date(Date.now() + 6 * DAY).toISOString();

  it('low_hours shows its message with Resume anyway, which resumes with acceptLowHours: true', async () => {
    const message =
      'You have 2 h of working time left today. This run may not finish before it runs out and would end Partly done.';
    const bodies = refusingRoute({ status: 409, code: 'low_hours', message });
    renderWithProviders(<RunStateCard run={cancelled(until())} />);
    fireEvent.click(screen.getByRole('button', { name: 'Resume run' }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(bodies).toEqual([undefined]);

    fireEvent.click(screen.getByRole('button', { name: 'Resume anyway' }));
    await vi.waitFor(() => expect(bodies).toHaveLength(2));
    expect(JSON.parse(bodies[1]!)).toEqual({ acceptLowHours: true });
    await vi.waitFor(() => expect(screen.queryByText(message)).toBeNull());
  });

  it.each([
    [
      409,
      'active_run_limit',
      "You have 3 active runs, the Free plan's limit. Cancel one or wait for one to end before starting another.",
    ],
    [
      429,
      'no_hours',
      "You have no working hours left. Email us to get more.",
    ],
  ])(
    '%s %s shows its message as the error, with no Resume anyway',
    async (status, code, message) => {
      refusingRoute({ status, code, message });
      renderWithProviders(<RunStateCard run={cancelled(until())} />);
      fireEvent.click(screen.getByRole('button', { name: 'Resume run' }));
      expect(await screen.findByText(message)).toBeTruthy();
      expect(
        screen.queryByRole('button', { name: 'Resume anyway' }),
      ).toBeNull();
    },
  );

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

describe('an out_of_hours run', () => {
  const DAY = 24 * 3600_000;
  const ooh = (): Run => ({
    ...run('cancelled'),
    resumableUntil: new Date(Date.now() + 20 * DAY).toISOString(),
    end: {
      reason: 'out_of_hours',
      detail: 'You ran out of working hours, so the run saved its work and stopped.',
      refunded: false,
      notDone: [],
      dropped: [],
    },
  });
  const balance = (leftMs: number) => ({
    status: 200,
    body: { leftMs, trial: 'active', onTrial: false, activeRuns: [] },
  });

  it('with no balance shows the card, the mailto and a disabled Resume with a hint', async () => {
    mockFetch({ 'GET /api/v1/usage/balance': () => balance(0) });
    renderWithProviders(<RunStateCard run={ooh()} />);
    expect(screen.getByRole('heading', { name: 'Out of working hours' })).toBeTruthy();
    expect(screen.getByText(/the run saved its work and stopped/)).toBeTruthy();
    expect(
      screen.getByRole('link', { name: 'Need more hours?' }).getAttribute('href'),
    ).toMatch(/^mailto:/);
    expect(await screen.findByText('Get more hours to resume')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Resume' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('with hours left enables Resume, which resumes', async () => {
    let resumed = 0;
    mockFetch({
      'GET /api/v1/usage/balance': () => balance(3_600_000),
      [`POST /api/v1/runs/${RUN_ID}/resume`]: () => {
        resumed++;
        return { status: 200, body: { run: {} } };
      },
    });
    renderWithProviders(<RunStateCard run={ooh()} />);
    const button = screen.getByRole('button', { name: 'Resume' }) as HTMLButtonElement;
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(screen.queryByText('Get more hours to resume')).toBeNull();
    fireEvent.click(button);
    await vi.waitFor(() => expect(resumed).toBe(1));
  });

  it.each([
    ['active', 'Need more hours?'],
    ['none', 'Connect GitHub'],
  ])('a no_hours refusal with trial %s shows %s', async (trial, link) => {
    mockFetch({
      'GET /api/v1/usage/balance': () => balance(3_600_000),
      [`POST /api/v1/runs/${RUN_ID}/resume`]: () => ({
        status: 429,
        body: { error: { code: 'no_hours', message: 'You have no hours left.', details: { trial } } },
      }),
    });
    renderWithProviders(<RunStateCard run={ooh()} />);
    const button = screen.getByRole('button', { name: 'Resume' }) as HTMLButtonElement;
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    expect(await screen.findByText('You have no hours left.')).toBeTruthy();
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(link);
    if (trial === 'none') expect(alert.textContent).not.toContain('Need more hours?');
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
            refunded: false,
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
      refunded: false,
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
