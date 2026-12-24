import { fireEvent, screen, waitFor } from '@testing-library/react';
import { mockFetch, renderWithProviders } from '../../test/render';
import { QuestionPage } from './QuestionPage';
import { withActions } from '../../test/actions';
import { USAGE_BALANCE_KEY } from '../../api/usage';

const RUN_ID = 'run_0192f0000000700000000000000000c3';
const Q_ID = 'q_0192f0000000700000000000000000a1';

const question = (over: Record<string, unknown> = {}) => ({
  id: Q_ID,
  runId: RUN_ID,
  runTitle: 'Checkout flow',
  kind: 'escalation',
  status: 'open',
  prompt: 'Where should refunds be stored?',
  reason: 'The spec says nothing about refunds.',
  evidence: null,
  options: [
    {
      id: 'table',
      label: 'A refunds table',
      detail: 'New table',
      recommended: false,
    },
    {
      id: 'column',
      label: 'A column on payments',
      detail: 'Simplest',
      recommended: true,
    },
  ],
  recommendationReason: 'Smallest change.',
  taskSeq: 2,
  blocksTaskSeqs: [2, 3],
  expiresAt: new Date(Date.now() + 90 * 60_000).toISOString(),
  createdAt: new Date().toISOString(),
  answer: null,
  parentQuestionId: null,
  followUpId: null,
  url: `http://app.test/runs/${RUN_ID}/questions/${Q_ID}`,
  ...over,
});

const getRoute = () => ({
  status: 200,
  body: {
    question: question(),
    run: { id: RUN_ID, title: 'Checkout flow', status: 'running' },
    openQuestionIds: [Q_ID],
  },
});

const render = () =>
  renderWithProviders(withActions(<QuestionPage />), {
    route: `/runs/${RUN_ID}/questions/${Q_ID}`,
    path: '/runs/:runId/questions/:questionId',
  });

describe('QuestionPage', () => {
  it('shows a real open question with the recommended option selected and the free-text option', async () => {
    mockFetch({ [`GET /api/v1/questions/${Q_ID}`]: getRoute });
    render();
    expect(
      await screen.findByRole('heading', {
        name: 'Where should refunds be stored?',
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('radio', { name: /A column on payments/ }),
    ).toBeChecked();
    expect(
      screen.getByRole('radio', { name: /A refunds table/ }),
    ).not.toBeChecked();
    expect(
      screen.getByRole('radio', { name: /Something else/ }),
    ).toBeInTheDocument();
  });

  it('shows every evidence item and why the recommended option is recommended (PRD 7.9)', async () => {
    mockFetch({
      [`GET /api/v1/questions/${Q_ID}`]: () => ({
        status: 200,
        body: {
          question: question({
            evidence: [
              { type: 'spec', quote: 'Refunds go in the ledger.' },
              {
                type: 'code',
                path: 'src/db/payments.ts',
                lines: '3–4',
                snippet: [{ n: 3, code: 'amount int' }],
              },
            ],
          }),
          run: { id: RUN_ID, title: 'Checkout flow', status: 'running' },
          openQuestionIds: [Q_ID],
        },
      }),
    });
    render();
    expect(
      await screen.findByText('Refunds go in the ledger.'),
    ).toBeInTheDocument();
    expect(screen.getByText('src/db/payments.ts')).toBeInTheDocument();
    expect(screen.getByText('Smallest change.')).toBeInTheDocument();
  });

  it('labels what the agent reported apart from the spec', async () => {
    mockFetch({
      [`GET /api/v1/questions/${Q_ID}`]: () => ({
        status: 200,
        body: {
          question: question({
            evidence: [
              { type: 'spec', quote: 'Refunds go in the ledger.' },
              { type: 'note', text: 'Last fixer summary: no code change.' },
            ],
          }),
          run: { id: RUN_ID, title: 'Checkout flow', status: 'running' },
          openQuestionIds: [Q_ID],
        },
      }),
    });
    render();
    const note = await screen.findByText('Last fixer summary: no code change.');
    expect(note.closest('blockquote')).toHaveTextContent(/^What the agent reported/);
    expect(
      screen.getByText('Refunds go in the ledger.').closest('blockquote'),
    ).toHaveTextContent(/^From the spec/);
  });

  it('posts { optionId } and shows the sent state', async () => {
    const fetchMock = mockFetch({
      [`GET /api/v1/questions/${Q_ID}`]: getRoute,
      [`POST /api/v1/questions/${Q_ID}/answer`]: () => ({
        status: 200,
        body: {
          question: question({
            status: 'answered',
            answer: {
              optionId: 'table',
              text: null,
              via: 'web',
              at: new Date().toISOString(),
            },
          }),
        },
      }),
    });
    render();
    fireEvent.click(
      await screen.findByRole('radio', { name: /A refunds table/ }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
    expect(
      await screen.findByRole('heading', {
        name: 'Answer sent. The run continues.',
      }),
    ).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(
      ([, init]) => init?.method === 'POST',
    );
    expect(JSON.parse(String(post![1]!.body))).toEqual({ optionId: 'table' });
  });

  it('registers Send answer as the primary action, disabled until valid, and submits through it', async () => {
    const fetchMock = mockFetch({
      [`GET /api/v1/questions/${Q_ID}`]: () => ({
        status: 200,
        body: {
          question: question({
            options: [
              { id: 'table', label: 'A refunds table', detail: 'x', recommended: false },
              { id: 'column', label: 'A column', detail: 'y', recommended: false },
            ],
          }),
          run: { id: RUN_ID, title: 'Checkout flow', status: 'running' },
          openQuestionIds: [Q_ID],
        },
      }),
      [`POST /api/v1/questions/${Q_ID}/answer`]: () => ({
        status: 200,
        body: { question: question({ status: 'answered' }) },
      }),
    });
    render();
    const action = await screen.findByRole('button', { name: 'action:question-send' });
    expect(action).toHaveTextContent('Send answer');
    expect(action).toHaveAttribute('data-kind', 'primary');
    expect(action).toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: /A refunds table/ }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'action:question-send' })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'action:question-send' }));
    expect(
      await screen.findByRole('heading', { name: 'Answer sent. The run continues.' }),
    ).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(post![1]!.body))).toEqual({ optionId: 'table' });
  });

  it('posts { text } for "Something else…"', async () => {
    const fetchMock = mockFetch({
      [`GET /api/v1/questions/${Q_ID}`]: getRoute,
      [`POST /api/v1/questions/${Q_ID}/answer`]: () => ({
        status: 200,
        body: { question: question({ status: 'answered' }) },
      }),
    });
    render();
    fireEvent.click(
      await screen.findByRole('radio', { name: /Something else/ }),
    );
    fireEvent.change(screen.getByLabelText('Your answer'), {
      target: { value: 'In the ledger' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
    await screen.findByRole('heading', {
      name: 'Answer sent. The run continues.',
    });
    const post = fetchMock.mock.calls.find(
      ([, init]) => init?.method === 'POST',
    );
    expect(JSON.parse(String(post![1]!.body))).toEqual({
      text: 'In the ledger',
    });
  });

  it('shows the server’s message on a 409', async () => {
    const message =
      'The time to answer this question ran out at 19 Nov 2026, 15:00 UTC. Continue the run to be asked again.';
    mockFetch({
      [`GET /api/v1/questions/${Q_ID}`]: getRoute,
      [`POST /api/v1/questions/${Q_ID}/answer`]: () => ({
        status: 409,
        body: { error: { code: 'question_expired', message } },
      }),
    });
    render();
    fireEvent.click(await screen.findByRole('button', { name: 'Send answer' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(
      screen.queryByRole('heading', {
        name: 'Answer sent. The run continues.',
      }),
    ).not.toBeInTheDocument();
  });

  it('shows "Question not found" for a 404', async () => {
    mockFetch({});
    render();
    expect(await screen.findByText('Question not found')).toBeInTheDocument();
  });

  it('shows the follow-up once it is asked after the answer', async () => {
    const FU = 'q_0192f0000000700000000000000000f1';
    let answered = false;
    mockFetch({
      [`GET /api/v1/questions/${Q_ID}`]: () => ({
        status: 200,
        body: {
          question: question(
            answered ? { status: 'answered', followUpId: FU } : {},
          ),
          run: { id: RUN_ID, title: 'Checkout flow', status: 'running' },
          openQuestionIds: answered ? [FU] : [Q_ID],
        },
      }),
      [`GET /api/v1/questions/${FU}`]: () => ({
        status: 200,
        body: {
          question: question({
            id: FU,
            kind: 'follow_up',
            prompt: 'Which column name?',
            parentQuestionId: Q_ID,
          }),
          run: { id: RUN_ID, title: 'Checkout flow', status: 'running' },
          openQuestionIds: [FU],
        },
      }),
      [`POST /api/v1/questions/${Q_ID}/answer`]: () => {
        answered = true;
        return {
          status: 200,
          body: { question: question({ status: 'answered' }) },
        };
      },
    });
    render();
    fireEvent.click(await screen.findByRole('button', { name: 'Send answer' }));
    await waitFor(
      () =>
        expect(
          screen.getByRole('heading', { name: 'Which column name?' }),
        ).toBeInTheDocument(),
      {
        timeout: 4000,
      },
    );
  });

  it('shows the expired state from the API, with the dropped tasks of an escalation', async () => {
    mockFetch({
      [`GET /api/v1/questions/${Q_ID}`]: () => ({
        status: 200,
        body: {
          question: question({
            status: 'expired',
            expiresAt: '2026-11-19T15:00:00Z',
            blocksTaskSeqs: [3, 4],
          }),
          run: { id: RUN_ID, title: 'Checkout flow', status: 'running' },
          openQuestionIds: [],
        },
      }),
    });
    render();
    const note = await screen.findByText(/This question expired at/);
    expect(note.parentElement).toHaveTextContent(
      /tasks 2, 3 and 4 were dropped\. The rest of the run continued\./i,
    );
    expect(
      screen.queryByRole('button', { name: 'Send answer' }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('list', { name: 'Options (expired)' }),
    ).toBeInTheDocument();
  });

  it('says the run was cancelled when a clarify question expired', async () => {
    mockFetch({
      [`GET /api/v1/questions/${Q_ID}`]: () => ({
        status: 200,
        body: {
          question: question({
            kind: 'clarify',
            taskSeq: null,
            blocksTaskSeqs: [],
            status: 'expired',
          }),
          run: { id: RUN_ID, title: 'Checkout flow', status: 'cancelled' },
          openQuestionIds: [],
        },
      }),
    });
    render();
    expect(
      await screen.findByText(/The run was cancelled before any work started/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Open the run' }),
    ).toBeInTheDocument();
  });

  it('switches to the expired state when the countdown reaches zero, then refetches', async () => {
    let calls = 0;
    const expiresAt = new Date(Date.now() + 1_500).toISOString();
    mockFetch({
      [`GET /api/v1/questions/${Q_ID}`]: () => {
        calls++;
        return {
          status: 200,
          body: {
            question: question({
              expiresAt,
              status: calls > 1 ? 'expired' : 'open',
            }),
            run: { id: RUN_ID, title: 'Checkout flow', status: 'running' },
            openQuestionIds: calls > 1 ? [] : [Q_ID],
          },
        };
      },
    });
    render();
    expect(
      await screen.findByRole('button', { name: 'Send answer' }),
    ).toBeInTheDocument();
    await waitFor(
      () =>
        expect(
          screen.getByText(/This question expired at/),
        ).toBeInTheDocument(),
      { timeout: 4000 },
    );
    await waitFor(() => expect(calls).toBeGreaterThan(1), { timeout: 4000 });
    expect(screen.queryByText(/just now/)).not.toBeInTheDocument();
  });

  const routeFor = (q: Record<string, unknown>) => () => ({
    status: 200,
    body: {
      question: q,
      run: { id: RUN_ID, title: 'Checkout flow', status: 'planning' },
      openQuestionIds: [Q_ID],
    },
  });

  it('labels a clarify question as Planning', async () => {
    mockFetch({
      [`GET /api/v1/questions/${Q_ID}`]: routeFor(
        question({ kind: 'clarify', taskSeq: null, blocksTaskSeqs: [] }),
      ),
    });
    render();
    await screen.findByRole('heading', {
      name: 'Where should refunds be stored?',
    });
    expect(screen.getByText('Planning')).toBeInTheDocument();
  });

  describe('a task approval', () => {
    const approval = question({
      kind: 'approval',
      taskSeq: null,
      blocksTaskSeqs: [],
      prompt: 'Approve the 2 planned tasks?',
      options: [
        { id: 'approve', label: 'Approve', detail: '', recommended: true },
        {
          id: 'feedback',
          label: 'Send feedback',
          detail: '',
          recommended: false,
        },
      ],
    });
    const task = (seq: number, title: string, deps: number[]) => ({
      id: `task_${seq}`,
      seq,
      engineTaskId: String(seq),
      title,
      repo: 'acme/api',
      state: 'not_started',
      blocked: false,
      waitingOnSeq: null,
      deps,
      activity: null,
      summary: null,
      linesAdded: 0,
      linesDeleted: 0,
      startedAt: null,
      finishedAt: null,
    });
    const runRoute = () => ({
      status: 200,
      body: {
        run: {
          id: RUN_ID,
          title: 'Checkout flow',
          status: 'waiting_for_you',
          provider: 'claude' as const,
          endReason: null,
          endDetail: null,
          repos: [
            {
              fullName: 'acme/api',
              baseBranch: 'main',
              headBranch: 'gx/x',
              prNumber: null,
              prUrl: null,
              prState: null,
              position: 0,
              engineGraph: null,
            },
          ],
          tasksDone: 0,
          tasksTotal: 2,
          needsInput: true,
          firstOpenQuestionId: Q_ID,
          paused: false,
          compute: { usedMs: 0, counting: false },
          createdAt: new Date().toISOString(),
          endedAt: null,
          url: 'x',
          prdPath: null,
          autonomy: 'ask',
          taskApproval: true,
          slicePrs: true,
          prSize: 'smaller',
          accessMode: 'api_key',
          branch: 'gx/x',
          signInUrl: null,
          signInExpiresAt: null,
          signIn: null,
          tasks: [task(1, 'Add the cart', []), task(2, 'Add checkout', [1])],
          decisions: [],
          openQuestionIds: [Q_ID],
        },
      },
    });

    it('lists the tasks and approves with optionId approve', async () => {
      const fetchMock = mockFetch({
        [`GET /api/v1/questions/${Q_ID}`]: routeFor(approval),
        [`GET /api/v1/runs/${RUN_ID}`]: runRoute,
        [`POST /api/v1/questions/${Q_ID}/answer`]: () => ({
          status: 200,
          body: { question: { ...approval, status: 'answered' } },
        }),
      });
      render();
      expect(await screen.findByText('Add checkout')).toBeInTheDocument();
      expect(screen.getByText('Task approval')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      expect(
        await screen.findByRole('heading', {
          name: 'Tasks approved. The run starts now.',
        }),
      ).toBeInTheDocument();
      const post = fetchMock.mock.calls.find(
        ([, init]) => init?.method === 'POST',
      );
      expect(JSON.parse(String(post![1]!.body))).toEqual({
        optionId: 'approve',
      });
    });

    it('needs text to send feedback, then sends it', async () => {
      const fetchMock = mockFetch({
        [`GET /api/v1/questions/${Q_ID}`]: routeFor(approval),
        [`GET /api/v1/runs/${RUN_ID}`]: runRoute,
        [`POST /api/v1/questions/${Q_ID}/answer`]: () => ({
          status: 200,
          body: { question: { ...approval, status: 'answered' } },
        }),
      });
      render();
      fireEvent.click(
        await screen.findByRole('button', { name: 'Send feedback' }),
      );
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Write what to change, or approve the tasks',
      );
      expect(
        fetchMock.mock.calls.some(([, init]) => init?.method === 'POST'),
      ).toBe(false);
      fireEvent.change(screen.getByLabelText('Feedback for the planner'), {
        target: { value: 'Add a README task' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Send feedback' }));
      expect(
        await screen.findByRole('heading', {
          name: 'Feedback sent. The planner is making a new list.',
        }),
      ).toBeInTheDocument();
      const post = fetchMock.mock.calls.find(
        ([, init]) => init?.method === 'POST',
      );
      expect(JSON.parse(String(post![1]!.body))).toEqual({
        text: 'Add a README task',
      });
    });
  });
});

describe('QuestionPage with no working hours left', () => {
  const hoursRoute = (leftMs: number) => () => ({
    status: 200,
    body: {
      grantedMs: 28_800_000,
      usedMs: 28_800_000 - leftMs,
      leftMs,
      trial: 'active',
      onTrial: false,
      activeRuns: [],
    },
  });
  const BANNER =
    'No working hours left. Answering will end this run as Partly done; finished work is still published.';

  it('warns above the form at leftMs 0', async () => {
    mockFetch({
      [`GET /api/v1/questions/${Q_ID}`]: getRoute,
      'GET /api/v1/usage/balance': hoursRoute(0),
    });
    render();
    const banner = await screen.findByText(BANNER);
    expect(banner.closest('[role="status"]')).toHaveClass('q-note-warn');
    expect(
      screen.getByRole('heading', { name: 'Where should refunds be stored?' }),
    ).toBeInTheDocument();
  });

  it('shows no warning while hours are left', async () => {
    mockFetch({
      [`GET /api/v1/questions/${Q_ID}`]: getRoute,
      'GET /api/v1/usage/balance': hoursRoute(60_000),
    });
    const { queryClient } = render();
    await screen.findByRole('heading', {
      name: 'Where should refunds be stored?',
    });
    await waitFor(() =>
      expect(queryClient.getQueryData(USAGE_BALANCE_KEY)).toBeDefined(),
    );
    expect(screen.queryByText(BANNER)).toBeNull();
  });

  it('shows no warning once the question is answered', async () => {
    mockFetch({
      [`GET /api/v1/questions/${Q_ID}`]: () => ({
        status: 200,
        body: {
          question: question({
            status: 'answered',
            answer: {
              optionId: 'column',
              text: null,
              via: 'web',
              at: new Date().toISOString(),
            },
          }),
          run: { id: RUN_ID, title: 'Checkout flow', status: 'running' },
          openQuestionIds: [],
        },
      }),
      'GET /api/v1/usage/balance': hoursRoute(0),
    });
    const { queryClient } = render();
    await waitFor(() =>
      expect(queryClient.getQueryData(USAGE_BALANCE_KEY)).toBeDefined(),
    );
    await waitFor(() =>
      expect(screen.queryByText('Loading question…')).toBeNull(),
    );
    expect(screen.queryByText(BANNER)).toBeNull();
  });
});
