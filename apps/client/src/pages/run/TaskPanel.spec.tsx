import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RunDetail, TaskView } from '@graph-execution-cloud/contracts';
import { toClientRun } from '../../api/runs';
import type { Run, Task } from '../../data/types';
import { mockFetch, renderWithProviders } from '../../test/render';
import { stubVirtualLayout } from '../../test/virtual';
import { TaskPanel } from './TaskPanel';

const RUN_ID = 'run_0192f0000000700000000000000000c3';
const TASK_ID = 'task_0192f000000070000000000000000001';

const view: TaskView = {
  id: TASK_ID,
  seq: 1,
  engineTaskId: '1',
  title: 'Add the cart',
  repo: 'acme/api',
  state: 'merged',
  blocked: false,
  waitingOnSeq: null,
  deps: [],
  activity: null,
  summary: 'Added the cart.',
  linesAdded: 14,
  linesDeleted: 2,
  startedAt: '2026-11-20T10:00:00.000Z',
  finishedAt: '2026-11-20T10:05:00.000Z',
  failureCause: null,
};

const RUN = {
  id: RUN_ID,
  title: 'Real run',
  status: 'running',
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
      reviewers: [],
      reviewResults: null,
      repoSettingsPath: '/settings/repos/acme/api',
    },
  ],
  tasksDone: 1,
  tasksTotal: 1,
  needsInput: false,
  paused: false,
  compute: { usedMs: 0, counting: false },
  createdAt: new Date().toISOString(),
  endedAt: null,
  url: `http://app.test/runs/${RUN_ID}`,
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
  tasks: [view],
  decisions: [],
  openQuestionIds: [],
  prs: [],
  firstOpenQuestionId: null,
  refunded: false,
  end: null,
  activity: [],
  demo: null,
  slices: null,
  publishing: { blocked: false, holdUntil: null, reason: null, repo: null, retrying: false },
  resumableUntil: null,
  waitingForAiSince: null,
  aiResetsAt: null,
  queuePosition: null,
} satisfies RunDetail;

const DETAIL = {
  task: {
    ...view,
    spec: 'A cart API with add and remove.',
    attempt: 1,
    diffFiles: [
      { path: 'src/cart.ts', added: 12, deleted: 2 },
      { path: 'src/cart.spec.ts', added: 2, deleted: 0 },
    ],
    hasTranscript: true,
  },
};

const TRANSCRIPT = {
  steps: [
    { seq: 0, source: '', kind: 'message', text: 'Reading the cart code.' },
    {
      seq: 1,
      source: '',
      kind: 'action',
      status: 'ok',
      text: 'Edit `src/cart.ts`',
      added: 12,
    },
    {
      seq: 2,
      source: '',
      kind: 'action',
      status: 'ok',
      text: 'Run `npm test`',
    },
  ],
  total: 3,
};

const base = `/api/v1/runs/${RUN_ID}/tasks/${TASK_ID}`;

function renderPanel(run: Run, task: Task) {
  return renderWithProviders(<TaskPanel task={task} run={run} />);
}

describe('TaskPanel', () => {
  beforeEach(() => stubVirtualLayout());

  it('shows a real task’s summary, spec, transcript and file stats from the API', async () => {
    const fetch = mockFetch({
      [`GET ${base}`]: () => ({ status: 200, body: DETAIL }),
      [`GET ${base}/transcript`]: () => ({ status: 200, body: TRANSCRIPT }),
    });
    const run = toClientRun(RUN);
    renderPanel(run, run.tasks[0]!);

    expect(
      await screen.findByText('A cart API with add and remove.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Added the cart.')).toBeInTheDocument();
    expect(await screen.findByText('in 2 files')).toBeInTheDocument();
    // The transcript is fetched only once its tab is open.
    expect(
      fetch.mock.calls.some(([u]) => String(u).includes('/transcript')),
    ).toBe(false);

    await userEvent.click(screen.getByRole('tab', { name: 'Transcript' }));
    const log = await screen.findByRole('log', { name: 'Agent transcript' });
    expect(within(log).getByText('Reading the cart code.')).toBeInTheDocument();
    expect(within(log).getByText('src/cart.ts').tagName).toBe('CODE');
    expect(within(log).getByText('+12')).toBeInTheDocument();
    expect(within(log).getByText('npm test')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: 'Diff stats' }));
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.textContent)).toEqual([
      'src/cart.ts+12−2',
      'src/cart.spec.ts+2−0',
    ]);
  });

  it('shows a header whenever the transcript source changes', async () => {
    const steps = ['Coder', 'Coder', 'Checks round 1', 'Fix round 1'].map(
      (source, seq) => ({ seq, kind: 'message', text: `line ${seq}`, source }),
    );
    mockFetch({
      [`GET ${base}`]: () => ({ status: 200, body: DETAIL }),
      [`GET ${base}/transcript`]: () => ({
        status: 200,
        body: { steps, total: steps.length },
      }),
    });
    const run = toClientRun(RUN);
    renderPanel(run, run.tasks[0]!);
    await userEvent.click(screen.getByRole('tab', { name: 'Transcript' }));
    const headings = await screen.findAllByRole('heading', { level: 4 });
    expect(headings.map((h) => h.textContent)).toEqual([
      'Coder',
      'Checks round 1',
      'Fix round 1',
    ]);
  });

  it('shows no header for steps without a source', async () => {
    mockFetch({
      [`GET ${base}`]: () => ({ status: 200, body: DETAIL }),
      [`GET ${base}/transcript`]: () => ({ status: 200, body: TRANSCRIPT }),
    });
    const run = toClientRun(RUN);
    renderPanel(run, run.tasks[0]!);
    await userEvent.click(screen.getByRole('tab', { name: 'Transcript' }));
    await screen.findByRole('log', { name: 'Agent transcript' });
    expect(screen.queryByRole('heading', { level: 4 })).toBeNull();
  });

  describe.each([
    ['validating', true],
    ['merging', true],
    ['running', true],
    ['merged', false],
    ['not_done', false],
  ] as const)('transcript polling while %s', (state, polls) => {
    it(polls ? 'keeps refetching' : 'does not refetch', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const fetch = mockFetch({
          [`GET ${base}`]: () => ({ status: 200, body: DETAIL }),
          [`GET ${base}/transcript`]: () => ({
            status: 200,
            body: TRANSCRIPT,
          }),
        });
        const run = toClientRun({
          ...RUN,
          tasks: [{ ...view, state }],
        } as RunDetail);
        renderPanel(run, run.tasks[0]!);
        await userEvent.click(screen.getByRole('tab', { name: 'Transcript' }));
        await screen.findByRole('log', { name: 'Agent transcript' });
        const count = () =>
          fetch.mock.calls.filter(([u]) => String(u).includes('/transcript'))
            .length;
        const before = count();
        await vi.advanceTimersByTimeAsync(11_000);
        if (polls) expect(count()).toBeGreaterThan(before);
        else expect(count()).toBe(before);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('says there is no transcript yet when it’s empty', async () => {
    mockFetch({
      [`GET ${base}`]: () => ({
        status: 200,
        body: { task: { ...DETAIL.task, hasTranscript: false } },
      }),
      [`GET ${base}/transcript`]: () => ({
        status: 200,
        body: { steps: [], total: 0 },
      }),
    });
    const run = toClientRun(RUN);
    renderPanel(run, run.tasks[0]!);
    await userEvent.click(screen.getByRole('tab', { name: 'Transcript' }));
    expect(await screen.findByText('No transcript yet.')).toBeInTheDocument();
  });

  it('shows why a not_done task failed', async () => {
    mockFetch({});
    const run = toClientRun({
      ...RUN,
      tasks: [
        {
          ...view,
          state: 'not_done',
          failureCause: 'The 375 px check timed out',
        },
      ],
    });
    renderPanel(run, { ...run.tasks[0]!, apiId: undefined });
    expect(screen.getByText('The 375 px check timed out')).toBeInTheDocument();
    expect(screen.queryByText(/A retry is/)).toBeNull();
  });

  it("says the engine didn't say why for a not_done task without a summary", async () => {
    mockFetch({});
    const run = toClientRun({
      ...RUN,
      tasks: [{ ...view, state: 'not_done' }],
    });
    renderPanel(run, { ...run.tasks[0]!, apiId: undefined });
    expect(screen.getByText("The engine didn't say why.")).toBeInTheDocument();
    expect(screen.queryByText(/A retry is/)).toBeNull();
  });

  it('shows the provider’s message for a task waiting for the AI provider', async () => {
    mockFetch({});
    const run = toClientRun({
      ...RUN,
      waitingForAiSince: '2026-11-20T10:06:00.000Z',
      tasks: [
        {
          ...view,
          state: 'not_started',
          failureCause: 'API Error: 429 You have reached your usage limit.',
        },
      ],
    });
    renderPanel(run, { ...run.tasks[0]!, apiId: undefined });
    expect(screen.getByText('Waiting for the AI provider:')).toBeInTheDocument();
    expect(screen.getByText('API Error: 429 You have reached your usage limit.', { exact: false })).toBeInTheDocument();
  });

  it('shows no failure for a merged task', async () => {
    mockFetch({});
    const run = toClientRun(RUN);
    renderPanel(run, { ...run.tasks[0]!, apiId: undefined });
    expect(screen.queryByText("The engine didn't say why.")).toBeNull();
  });

  it('keeps using the sample fields for a preview task', async () => {
    const fetch = mockFetch({});
    const run = toClientRun(RUN);
    const task: Task = {
      ...run.tasks[0]!,
      apiId: undefined,
      summary: 'Sample summary.',
      transcript: [
        { seq: 0, source: 'Coder', kind: 'message', text: 'Sample line.' },
      ],
      diff: {
        added: 3,
        deleted: 1,
        files: [{ path: 'a.ts', added: 3, deleted: 1 }],
      },
    };
    renderPanel(run, task);
    expect(screen.getByText('Sample summary.')).toBeInTheDocument();
    expect(screen.getByText('in 1 files')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Transcript' }));
    expect(screen.getByText('Sample line.')).toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });
});
