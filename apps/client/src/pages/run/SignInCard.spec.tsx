import { fireEvent, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { toClientRun } from '../../api/runs';
import type { Run } from '../../data/types';
import { mockFetch, renderWithProviders } from '../../test/render';
import { RunStateCard } from './RunStateCard';

const baseRun = {
  id: 'run_x',
  title: 'Notes',
  status: 'signing_in',
  repos: [{ name: 'acme/api', base: 'main' }],
  tasks: [],
  decisions: [],
  prs: [],
  compute: { usedMin: 0, counting: false },
} as unknown as Run;

const LINK = 'https://claude.ai/oauth/authorize?code=true&state=abc';

describe('the signing_in card', () => {
  it('opens the real link in a new tab and counts down to the deadline', () => {
    // Freeze the clock so a slow render under load can't shift the countdown.
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const expiresAt = new Date(Date.now() + 12 * 60_000 + 30_000).toISOString();
    renderWithProviders(
      <RunStateCard
        run={{ ...baseRun, signIn: { url: LINK, expiresAt, recovery: false } }}
      />,
    );
    const link = screen.getByRole('link', { name: /Open sign-in link/ });
    expect(link).toHaveAttribute('href', LINK);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noreferrer');
    expect(screen.getByText('12:30')).toBeInTheDocument();
    expect(screen.queryByText(/workspace had to restart/)).toBeNull();
  });

  it('says the link is being prepared, and why a recovered run signs in again', () => {
    const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
    renderWithProviders(
      <RunStateCard
        run={{ ...baseRun, signIn: { url: null, expiresAt, recovery: true } }}
      />,
    );
    expect(
      screen.getByText('Preparing your sign-in link…'),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: /Open sign-in link/ }),
    ).toBeNull();
    expect(
      screen.getByText(
        "The run's workspace had to restart, so please sign in again.",
      ),
    ).toBeInTheDocument();
  });

  it('maps the API’s sign-in onto the run', () => {
    const run = toClientRun({
      id: 'run_x',
      title: 'Notes',
      status: 'signing_in',
      provider: 'claude' as const,
      endReason: null,
      endDetail: null,
      repos: [],
      tasksDone: 0,
      tasksTotal: 0,
      needsInput: false,
      firstOpenQuestionId: null,
      paused: false,
      compute: { usedMs: 0, counting: false },
      refunded: false,
      end: null,
      createdAt: new Date().toISOString(),
      endedAt: null,
      url: 'http://app.test/runs/run_x',
      prdPath: null,
      autonomy: 'ask',
      taskApproval: false,
      slicePrs: true,
      prSize: 'smaller',
      accessMode: 'subscription',
      branch: 'gx/run_x',
      signInUrl: LINK,
      signInExpiresAt: '2026-11-20T12:30:00.000Z',
      signIn: {
        url: LINK,
        userCode: null,
        expiresAt: '2026-11-20T12:30:00.000Z',
        reason: 'recovery',
      },
      tasks: [],
      decisions: [],
      openQuestionIds: [],
    });
    expect(run.signIn).toEqual({
      url: LINK,
      userCode: null,
      expiresAt: '2026-11-20T12:30:00.000Z',
      recovery: true,
    });
  });
});

const CODEX_LINK = 'https://auth.openai.com/codex/device';

describe('the Codex signing_in card', () => {
  const codexRun = (signIn: Run['signIn']) =>
    ({ ...baseRun, provider: 'codex', signIn }) as Run;
  const expiresAt = () => new Date(Date.now() + 20 * 60_000).toISOString();

  it('shows the link and the user code in a copy field, with no code box and no mention of Claude', () => {
    const { container } = renderWithProviders(
      <RunStateCard
        run={codexRun({
          url: CODEX_LINK,
          userCode: 'ABCD-1234',
          expiresAt: expiresAt(),
          recovery: false,
        })}
      />,
    );
    expect(
      screen.getByRole('link', { name: /Open sign-in link/ }),
    ).toHaveAttribute('href', CODEX_LINK);
    expect(screen.getByLabelText('Sign-in code')).toHaveValue('ABCD-1234');
    expect(screen.getByRole('button', { name: /copy/i })).toBeInTheDocument();
    expect(
      screen.getByText(
        'Sign in with your ChatGPT account and enter this code. The run continues by itself.',
      ),
    ).toBeInTheDocument();
    // The copy field is read-only: there's nothing to type a code into.
    const fields = container.querySelectorAll('input, textarea');
    expect(fields).toHaveLength(1);
    expect(fields[0]).toHaveAttribute('readonly');
    expect(screen.queryByPlaceholderText(/Paste the code/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Submit code/ })).toBeNull();
    expect(container.textContent).not.toMatch(/Claude/);
  });

  it('always shows the newest link and code', () => {
    const first = codexRun({
      url: CODEX_LINK,
      userCode: 'ABCD-1234',
      expiresAt: expiresAt(),
      recovery: false,
    });
    const second = codexRun({
      url: `${CODEX_LINK}?n=2`,
      userCode: 'WXYZ-98765',
      expiresAt: expiresAt(),
      recovery: false,
    });
    // The live run changes under the card, as `useRunStream` refetches it.
    function Live() {
      const [run, setRun] = useState(first);
      return (
        <>
          <button type="button" onClick={() => setRun(second)}>
            next
          </button>
          <RunStateCard run={run} />
        </>
      );
    }
    renderWithProviders(<Live />);
    expect(screen.getByLabelText('Sign-in code')).toHaveValue('ABCD-1234');
    fireEvent.click(screen.getByRole('button', { name: 'next' }));
    expect(screen.getByLabelText('Sign-in code')).toHaveValue('WXYZ-98765');
    expect(
      screen.getByRole('link', { name: /Open sign-in link/ }),
    ).toHaveAttribute('href', `${CODEX_LINK}?n=2`);
  });

  it('says the link is being prepared until the code is there', () => {
    const { container } = renderWithProviders(
      <RunStateCard
        run={codexRun({
          url: null,
          userCode: null,
          expiresAt: expiresAt(),
          recovery: true,
        })}
      />,
    );
    expect(
      screen.getByText('Preparing your sign-in link…'),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: /Open sign-in link/ }),
    ).toBeNull();
    expect(container.textContent).not.toMatch(/Claude/);
  });
});

describe('the sign-in code box', () => {
  const signIn = {
    url: LINK,
    expiresAt: new Date(Date.now() + 20 * 60_000).toISOString(),
    recovery: false,
  };
  afterEach(() => vi.unstubAllGlobals());

  function type(code: string) {
    fireEvent.change(screen.getByLabelText('Sign-in code'), {
      target: { value: code },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
  }

  it('sends the trimmed code to the run and clears the box', async () => {
    const fetch = mockFetch({
      'POST /api/v1/runs/run_x/sign-in-code': () => ({
        status: 200,
        body: { ok: true, message: 'Signed in. The run is starting.' },
      }),
    });
    renderWithProviders(<RunStateCard run={{ ...baseRun, signIn }} />);
    type('  the-code#state  ');
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/v1/runs/run_x/sign-in-code'),
        expect.anything(),
      ),
    );
    const init = fetch.mock.calls.find((c) =>
      String(c[0]).includes('sign-in-code'),
    )![1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({ code: 'the-code#state' });
    expect(screen.getByLabelText('Sign-in code')).toHaveValue('');
  });

  it('says so when Claude rejects the code', async () => {
    mockFetch({
      'POST /api/v1/runs/run_x/sign-in-code': () => ({
        status: 422,
        body: {
          error: {
            code: 'sign_in_code_rejected',
            message: 'Claude rejected the code.',
          },
        },
      }),
    });
    renderWithProviders(<RunStateCard run={{ ...baseRun, signIn }} />);
    type('wrong');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Claude didn’t accept that code.',
    );
  });

  it('asks for a code instead of sending an empty one', () => {
    const fetch = mockFetch({});
    renderWithProviders(<RunStateCard run={{ ...baseRun, signIn }} />);
    type('   ');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Paste the code from the sign-in page.',
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('waits for the link before it takes a code, and is absent on sample runs', () => {
    const { unmount } = renderWithProviders(
      <RunStateCard
        run={{ ...baseRun, signIn: { ...signIn, url: null } }}
      />,
    );
    expect(screen.getByLabelText('Sign-in code')).toBeDisabled();
    unmount();
    renderWithProviders(<RunStateCard run={baseRun} />);
    expect(screen.queryByLabelText('Sign-in code')).toBeNull();
  });
});
