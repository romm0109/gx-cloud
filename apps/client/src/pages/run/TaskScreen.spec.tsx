import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { mockFetch } from '../../test/render';
import { stubVirtualLayout } from '../../test/virtual';
import { stubMedia } from '../../test/actions';
import { RunPage } from './RunPage';
import { TaskScreen } from './TaskScreen';

const RUN_ID = 'run_0192f0000000700000000000000000c3';
const PHONE = '(max-width: 599px)';
const RAIL = '(min-width: 600px) and (pointer: coarse)';
const taskId = (seq: number) => `task_0192f00000007000000000000000000${seq}`;

const taskView = (seq: number, over: Record<string, unknown> = {}) => ({
  id: taskId(seq),
  seq,
  engineTaskId: String(seq),
  title: `Task title ${seq}`,
  repo: 'acme/api',
  state: 'not_started',
  blocked: false,
  waitingOnSeq: null,
  deps: [],
  activity: null,
  step: null,
  summary: null,
  linesAdded: 0,
  linesDeleted: 0,
  startedAt: null,
  finishedAt: null,
  failureCause: null,
  ...over,
});

const decision = (taskSeq: number, question: string) => ({
  id: `dec_0192f0000000700000000000000000d${taskSeq}`,
  taskSeq,
  question,
  outcome: 'Went with Postgres.',
  by: 'arbiter',
  decidedBy: 'arbiter',
  action: 'continue',
  summary: 'Went with Postgres.',
  reasoning: '',
  createdAt: '2026-11-20T10:01:00.000Z',
});

const RUN = {
  id: RUN_ID,
  title: 'Real planned run',
  status: 'running',
  provider: 'claude',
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
  tasksDone: 1,
  tasksTotal: 3,
  needsInput: false,
  firstOpenQuestionId: null,
  paused: false,
  compute: {
    usedMs: 600_000,
    counting: false,
  },
  createdAt: new Date().toISOString(),
  endedAt: null,
  url: `http://app.test/runs/${RUN_ID}`,
  refunded: false,
  prdPath: null,
  autonomy: 'ask',
  taskApproval: false,
  slicePrs: true,
  prSize: 'smaller',
  accessMode: 'api_key',
  branch: 'gx/run_c3',
  signInUrl: null,
  signInExpiresAt: null,
  signIn: null,
  tasks: [
    taskView(1, { title: 'Add the cart', state: 'merged' }),
    taskView(2, {
      title: 'Add checkout',
      state: 'running',
      deps: [1],
      startedAt: new Date().toISOString(),
    }),
    taskView(3, { title: 'Add receipts', deps: [2] }),
  ],
  decisions: [
    decision(2, 'Which database for orders?'),
    decision(3, 'Receipt format?'),
  ],
  openQuestionIds: [],
  prs: [{ repo: 'acme/api', number: null, url: null, state: 'pending' }],
  end: null,
  activity: [],
  demo: null,
  slices: null,
  publishing: { blocked: false, holdUntil: null, reason: null, repo: null, retrying: false },
  resumableUntil: null,
  waitingForAiSince: null,
  aiResetsAt: null,
};

function routes() {
  mockFetch({
    [`GET /api/v1/runs/${RUN_ID}`]: () => ({ status: 200, body: { run: RUN } }),
    [`GET /api/v1/runs/${RUN_ID}/tasks/${taskId(2)}`]: () => ({
      status: 200,
      body: {
        task: {
          ...taskView(2, {
            title: 'Add checkout',
            state: 'running',
            deps: [1],
          }),
          spec: 'Checkout.',
          attempt: 1,
          diffFiles: [],
          hasTranscript: true,
        },
      },
    }),
    [`GET /api/v1/runs/${RUN_ID}/tasks/${taskId(2)}/transcript`]: () => ({
      status: 200,
      body: {
        steps: [
          {
            seq: 0,
            source: 'Coder',
            kind: 'message',
            text: 'Writing the checkout handler.',
          },
        ],
        total: 1,
      },
    }),
  });
}

function renderAt(route: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      { path: '/runs/:runId', element: <RunPage /> },
      { path: '/runs/:runId/tasks/:seq', element: <TaskScreen /> },
    ],
    { initialEntries: [route] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

afterEach(() => vi.unstubAllGlobals());

describe('TaskScreen', () => {
  beforeEach(() => stubVirtualLayout());

  it.each([
    ['phone', [PHONE]],
    ['one-column rail', [RAIL]],
  ])(
    'at %s width, tapping a task opens it full screen, and back returns to the summary',
    async (_name, media) => {
      stubMedia(media);
      routes();
      const router = renderAt(`/runs/${RUN_ID}`);
      const user = userEvent.setup();

      await user.click(
        await screen.findByRole('link', { name: 'Add checkout' }),
      );
      expect(router.state.location.pathname).toBe(`/runs/${RUN_ID}/tasks/2`);

      expect(
        await screen.findByRole('heading', { level: 1, name: /Add checkout/ }),
      ).toBeInTheDocument();
      // The graph highlights the task.
      const graph = screen.getByRole('region', { name: 'Task graph' });
      expect(
        within(graph).getByRole('button', { name: /^Task 2, Add checkout/ }),
      ).toHaveAttribute('aria-pressed', 'true');
      expect(
        within(graph).getByRole('button', { name: /^Task 3, Add receipts/ }),
      ).toHaveAttribute('aria-pressed', 'false');

      // Transcript and diff tabs.
      await user.click(screen.getByRole('tab', { name: 'Transcript' }));
      expect(
        await screen.findByText('Writing the checkout handler.'),
      ).toBeInTheDocument();
      expect(
        screen.getByRole('tab', { name: 'Diff stats' }),
      ).toBeInTheDocument();

      // Only this task's decisions.
      const decisions = screen.getByRole('region', { name: 'Decisions' });
      expect(
        within(decisions).getByText('Which database for orders?'),
      ).toBeInTheDocument();
      expect(within(decisions).queryByText('Receipt format?')).toBeNull();

      await user.click(screen.getByRole('button', { name: 'Back' }));
      expect(router.state.location.pathname).toBe(`/runs/${RUN_ID}`);
      expect(
        await screen.findByRole('link', { name: 'Add checkout' }),
      ).toBeInTheDocument();
    },
  );

  it('a finished task in the Done line opens full screen too', async () => {
    stubMedia([PHONE]);
    routes();
    const router = renderAt(`/runs/${RUN_ID}`);
    await userEvent
      .setup()
      .click(await screen.findByRole('link', { name: 'Add the cart' }));
    expect(router.state.location.pathname).toBe(`/runs/${RUN_ID}/tasks/1`);
  });

  it('opened directly, back goes to the run', async () => {
    stubMedia([PHONE]);
    routes();
    const router = renderAt(`/runs/${RUN_ID}/tasks/2`);
    await screen.findByRole('heading', { level: 1, name: /Add checkout/ });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Back' }));
    expect(router.state.location.pathname).toBe(`/runs/${RUN_ID}`);
  });

  it('at desktop width, the route redirects to the run page', async () => {
    stubMedia([]);
    routes();
    const router = renderAt(`/runs/${RUN_ID}/tasks/2`);
    await screen.findAllByRole('heading', { name: 'Real planned run' });
    expect(router.state.location.pathname).toBe(`/runs/${RUN_ID}`);
  });
});
