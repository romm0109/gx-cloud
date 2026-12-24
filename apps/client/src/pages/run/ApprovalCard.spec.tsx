import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Question, Run } from '../../data/types';
import { mockFetch, renderWithProviders } from '../../test/render';
import { RunPage } from './RunPage';
import { ApprovalCard, APPROVAL_NEEDS_TEXT } from './RunStateCard';

const RUN_ID = 'run_0192f0000000700000000000000000c3';
const Q_ID = 'q_0192f0000000700000000000000000a1';

const options = [
  { id: 'approve', label: 'Approve', detail: '', recommended: true },
  { id: 'feedback', label: 'Send feedback', detail: '', recommended: false },
];

const questionView = (over: Record<string, unknown> = {}) => ({
  id: Q_ID,
  runId: RUN_ID,
  runTitle: 'Shop',
  kind: 'approval',
  status: 'open',
  prompt: 'Approve the 2 planned tasks?',
  reason: 'You asked to approve the tasks.',
  evidence: null,
  options,
  recommendationReason: 'It follows the PRD.',
  taskSeq: null,
  blocksTaskSeqs: [],
  expiresAt: new Date(Date.now() + 90 * 60_000).toISOString(),
  createdAt: new Date().toISOString(),
  answer: null,
  parentQuestionId: null,
  followUpId: null,
  url: `http://app.test/runs/${RUN_ID}/questions/${Q_ID}`,
  ...over,
});

const run = {
  id: RUN_ID,
  title: 'Shop',
  status: 'waiting_for_you',
  repos: [{ name: 'acme/api', base: 'main' }],
  tasks: [
    { id: 1, title: 'Add the cart', state: 'not_started', deps: [] },
    { id: 2, title: 'Add checkout', state: 'not_started', deps: [1] },
  ],
} as unknown as Run;

const question = {
  id: Q_ID,
  apiId: Q_ID,
  runId: RUN_ID,
  taskId: 0,
  kind: 'approval',
  status: 'open',
  prompt: 'Approve the 2 planned tasks?',
  reason: '',
  options,
  expiresIn: '1 h 30 min',
  expiresInMin: 90,
  blocks: [],
} as Question;

const answerRoute =
  (answer: { optionId: string | null; text: string | null }) =>
  (init: RequestInit) => ({
    status: 200,
    body: {
      question: questionView({
        status: 'answered',
        answer: { ...answer, via: 'web', at: new Date().toISOString() },
      }),
      sent: init.body,
    },
  });

const detail = {
  id: RUN_ID,
  title: 'Shop',
  status: 'waiting_for_you',
  provider: 'claude' as const,
  endReason: null,
  endDetail: null,
  repos: [
    {
      fullName: 'acme/api',
      baseBranch: 'main',
      headBranch: 'gx/run_c3',
      prNumber: null,
      prUrl: null,
      prState: null,
      position: 0,
      engineGraph: null,
    },
  ],
  tasksDone: 0,
  tasksTotal: 1,
  needsInput: true,
  firstOpenQuestionId: Q_ID,
  paused: false,
  compute: { usedMs: 0, counting: false },
  createdAt: new Date().toISOString(),
  endedAt: null,
  url: `http://app.test/runs/${RUN_ID}`,
  prdPath: null,
  autonomy: 'ask',
  taskApproval: true,
  slicePrs: true,
  prSize: 'smaller',
  accessMode: 'api_key',
  branch: 'gx/run_c3',
  signInUrl: null,
  signInExpiresAt: null,
  signIn: null,
  tasks: [
    {
      id: 'task_1',
      seq: 1,
      engineTaskId: '1',
      title: 'Add the cart',
      repo: 'acme/api',
      state: 'not_started',
      blocked: false,
      waitingOnSeq: null,
      deps: [],
      activity: null,
      summary: null,
      linesAdded: 0,
      linesDeleted: 0,
      startedAt: null,
      finishedAt: null,
    },
  ],
  decisions: [],
  openQuestionIds: [Q_ID],
  prs: [],
};

describe('ApprovalCard', () => {
  it('Approve answers the approval question with optionId approve and shows the sent state', async () => {
    const fetchMock = mockFetch({
      [`POST /api/v1/questions/${Q_ID}/answer`]: answerRoute({
        optionId: 'approve',
        text: null,
      }),
    });
    renderWithProviders(<ApprovalCard run={run} question={question} />);
    expect(screen.getByText('Add the cart')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Approve plan' }));
    expect(
      await screen.findByText('Plan approved. The run starts now.'),
    ).toBeInTheDocument();
    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(String(init!.body))).toEqual({ optionId: 'approve' });
  });

  it('Send feedback with empty text shows what to do and sends nothing', async () => {
    const fetchMock = mockFetch({});
    renderWithProviders(<ApprovalCard run={run} question={question} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send feedback' }));
    expect(screen.getByRole('alert')).toHaveTextContent(APPROVAL_NEEDS_TEXT);
    expect(APPROVAL_NEEDS_TEXT).toBe(
      'Write what to change, or approve the tasks',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Send feedback sends the text and shows that the planner is revising', async () => {
    const fetchMock = mockFetch({
      [`POST /api/v1/questions/${Q_ID}/answer`]: answerRoute({
        optionId: null,
        text: 'Add a README task',
      }),
    });
    renderWithProviders(<ApprovalCard run={run} question={question} />);
    fireEvent.change(screen.getByLabelText(/Feedback for the planner/), {
      target: { value: 'Add a README task' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send feedback' }));
    expect(
      await screen.findByText(
        'Feedback sent. The planner is revising the tasks.',
      ),
    ).toBeInTheDocument();
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toEqual({
      text: 'Add a README task',
    });
  });

  it('shows the server’s message when the answer fails', async () => {
    mockFetch({
      [`POST /api/v1/questions/${Q_ID}/answer`]: () => ({
        status: 409,
        body: {
          error: {
            code: 'question_not_open',
            message: 'This question was already answered.',
          },
        },
      }),
    });
    renderWithProviders(<ApprovalCard run={run} question={question} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve plan' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        'This question was already answered.',
      ),
    );
  });

  it('appears on the run page with the run’s open approval question', async () => {
    let approved = false;
    const fetchMock = mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({
        status: 200,
        body: { run: detail },
      }),
      // Answered, it isn't listed as open any more, though the run hasn't moved on yet.
      [`GET /api/v1/runs/${RUN_ID}/questions`]: () => ({
        status: 200,
        body: { questions: approved ? [] : [questionView()] },
      }),
      [`POST /api/v1/questions/${Q_ID}/answer`]: (init) => {
        approved = true;
        return answerRoute({ optionId: 'approve', text: null })(init);
      },
    });
    renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    expect(
      await screen.findByRole('heading', { name: 'Waiting for approval' }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([u]) => String(u).includes('/questions')),
      ).toBe(true),
    );
    // Let the questions load before answering, so the card has the real question.
    await new Promise((r) => setTimeout(r, 20));
    fireEvent.click(screen.getByRole('button', { name: 'Approve plan' }));
    expect(
      await screen.findByText('Plan approved. The run starts now.'),
    ).toBeInTheDocument();
    const loads = () =>
      fetchMock.mock.calls.filter(([u]) => String(u).includes('/questions?'))
        .length;
    await waitFor(() => expect(loads()).toBeGreaterThan(1));
    await waitFor(() =>
      expect(screen.queryByText(/needs your answer/)).toBeNull(),
    );
    expect(
      screen.getByText('Plan approved. The run starts now.'),
    ).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(
        ([u, i]) =>
          String(u).endsWith(`/questions/${Q_ID}/answer`) &&
          i?.method === 'POST',
      ),
    ).toBe(true);
  });
});

describe('a question that is not the plan approval', () => {
  const show = (
    question: Record<string, unknown>,
    states: string[],
    over: Record<string, unknown> = {},
  ) => {
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({
        status: 200,
        body: {
          run: {
            ...detail,
            tasks: states.map((state, i) => ({
              ...detail.tasks[0],
              id: `task_${i + 1}`,
              seq: i + 1,
              title: `Task ${i + 1}`,
              state,
            })),
            ...over,
          },
        },
      }),
      [`GET /api/v1/runs/${RUN_ID}/questions`]: () => ({
        status: 200,
        body: { questions: [questionView(question)] },
      }),
    });
    renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
  };

  const expectAnswerCard = async (prompt: string) => {
    const card = (
      await screen.findByRole('heading', { name: prompt })
    ).closest('section')!;
    expect(
      within(card).getByRole('heading', { name: 'Waiting for your answer' }),
    ).toBeInTheDocument();
    expect(
      within(card).getByRole('link', { name: 'Answer the question' }),
    ).toHaveAttribute('href', `/runs/${RUN_ID}/questions/${Q_ID}`);
    expect(card).toHaveTextContent('expires in 1 h 30 min');
    expect(screen.queryByText(/waiting for approval/i)).toBeNull();
    expect(screen.queryByText(/Nothing runs until you approve/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve plan' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send feedback' })).toBeNull();
    return card;
  };

  it('asked while the tasks run links to the question and keeps the work in view', async () => {
    show(
      {
        kind: 'escalation',
        prompt: 'Which greeting?',
        taskSeq: 2,
        blocksTaskSeqs: [2, 3],
      },
      ['merged', 'escalated', 'not_started'],
    );
    const card = await expectAnswerCard('Which greeting?');
    expect(card).toHaveTextContent(
      'Task 1 is done. Tasks 2 and 3 wait for this question.',
    );
    expect(
      screen.getByText('Waiting for your answer · 1 of 3 done'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: /^Task graph/ }),
    ).toBeInTheDocument();
  });

  it.each(['waiting_for_you', 'planning'])(
    'asked by the planner says so while the run is %s',
    async (status) => {
      show({ kind: 'clarify', prompt: 'Which database?' }, [], {
        status,
        paused: true,
        openQuestionIds: [Q_ID, 'q_2'],
      });
      const card = await expectAnswerCard('Which database?');
      expect(card).toHaveTextContent('2 questions wait for you.');
      expect(card).not.toHaveTextContent(/\bdone\b|for this question/);
    },
  );
});

describe('a plan approval the run has moved on from', () => {
  it('does not come back when a later question is answered elsewhere', async () => {
    let status = 'waiting_for_you';
    let open: Record<string, unknown>[] = [questionView()];
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({
        status: 200,
        body: { run: { ...detail, status, needsInput: open.length > 0 } },
      }),
      [`GET /api/v1/runs/${RUN_ID}/questions`]: () => ({
        status: 200,
        body: { questions: open },
      }),
    });
    const { queryClient } = renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    const approve = () => screen.queryByRole('button', { name: 'Approve plan' });
    await waitFor(() => expect(approve()).not.toBeNull());

    status = 'running';
    open = [];
    await act(() => queryClient.invalidateQueries());
    await waitFor(() => expect(approve()).toBeNull());

    // A later question, already answered in another tab: the run still waits to go on.
    status = 'waiting_for_you';
    await act(() => queryClient.invalidateQueries());
    expect(
      await screen.findByRole('heading', { name: 'Waiting for your answer' }),
    ).toBeInTheDocument();
    expect(approve()).toBeNull();
  });
});

describe('ApprovalCard PR count line', () => {
  const sliceView = (seq: number) => ({
    seq,
    title: `Slice ${seq}`,
    summary: '',
    parentSeq: null,
    state: 'pending',
    tasks: [seq],
    prs: [],
    demo: null,
    engineGraphs: [],
  });

  it('says the run opens one PR per repo for a run with one slice', () => {
    mockFetch({});
    renderWithProviders(
      <ApprovalCard run={{ ...run, slices: null }} question={question} />,
    );
    expect(
      screen.getByText('This run opens one PR per repo.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/stacked PRs/)).toBeNull();
  });

  it('says the run opens 3 stacked PRs for a run with three slices', () => {
    mockFetch({});
    renderWithProviders(
      <ApprovalCard
        run={
          {
            ...run,
            slices: [sliceView(1), sliceView(2), sliceView(3)],
          } as unknown as Run
        }
        question={question}
      />,
    );
    expect(
      screen.getByText('This run opens 3 stacked PRs.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('This run opens one PR per repo.')).toBeNull();
  });
});
