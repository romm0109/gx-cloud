import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { mockFetch, renderWithProviders } from '../../test/render';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router';
import {
  PageActionsProvider,
  usePageActionsList,
} from '../../layout/PageActions';
import { RunPage } from './RunPage';

const graphs = vi.hoisted(() => ({
  options: [] as { onSelect?: (id: string) => void }[],
}));
vi.mock('graph-execution/graph', async (orig) => {
  const actual = await orig<typeof import('graph-execution/graph')>();
  return {
    ...actual,
    mountGraph: (
      host: HTMLElement,
      o: Parameters<typeof actual.mountGraph>[1],
    ) => {
      graphs.options.push(o ?? {});
      return actual.mountGraph(host, o);
    },
  };
});

const RUN_ID = 'run_0192f0000000700000000000000000c3';

const taskView = (seq: number, over: Record<string, unknown>) => ({
  id: `task_0192f00000007000000000000000000${seq}`,
  seq,
  engineTaskId: String(seq),
  title: `Task title ${seq}`,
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
  ...over,
});

const RUN = {
  id: RUN_ID,
  title: 'Real planned run',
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
  tasksTotal: 3,
  needsInput: false,
  paused: false,
  compute: {
    usedMs: 600_000,
    counting: false,
  },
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
  tasks: [
    taskView(1, {
      title: 'Add the cart',
      state: 'merged',
      startedAt: '2026-11-20T10:00:00.000Z',
      finishedAt: '2026-11-20T10:05:00.000Z',
    }),
    taskView(2, {
      title: 'Add checkout',
      state: 'running',
      deps: [1],
      startedAt: new Date().toISOString(),
    }),
    taskView(3, {
      title: 'Add receipts',
      deps: [1],
      blocked: true,
      waitingOnSeq: 1,
    }),
  ],
  decisions: [],
  openQuestionIds: [],
  prs: [{ repo: 'acme/api', number: null, url: null, state: 'pending' }],
};

const nodes = () =>
  within(screen.getByRole('list', { name: /^Task graph,/ })).getAllByRole(
    'listitem',
  );

describe('RunPage', () => {
  it('shows the provider chip in the header, on desktop and mobile, and no "Claude" on a Codex run', async () => {
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({
        status: 200,
        body: { run: { ...RUN, provider: 'codex' } },
      }),
    });
    const { container } = renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    await screen.findAllByRole('heading', { name: 'Real planned run' });
    const chips = screen.getAllByTestId('provider-chip');
    expect(chips.map((c) => c.textContent)).toEqual(['Codex', 'Codex']);
    const mobile = container.querySelector('.run-mobile') as HTMLElement;
    expect(within(mobile).getByTestId('provider-chip')).toHaveTextContent(
      'Codex',
    );
    expect(container.textContent).not.toMatch(/Claude/);
  });

  describe('compute', () => {
    const TODAY = {
      grantedMs: 28_800_000,
      usedMs: 23_400_000,
      leftMs: 5_400_000,
      trial: 'none',
      onTrial: false,
      activeRuns: [],
    };

    it('shows "This run:" with no limit and, apart from it, the hours balance meter', async () => {
      mockFetch({
        [`GET /api/v1/runs/${RUN_ID}`]: () => ({
          status: 200,
          body: { run: RUN },
        }),
        'GET /api/v1/usage/balance': () => ({ status: 200, body: TODAY }),
      });
      const { container } = renderWithProviders(<RunPage />, {
        route: `/runs/${RUN_ID}`,
        path: '/runs/:runId',
      });
      await screen.findAllByRole('heading', { name: 'Real planned run' });
      // Desktop header and phone summary.
      const lines = screen.getAllByText('This run: 10 min');
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(line.textContent).not.toMatch(/\bof\b/);
        expect(line.closest('[role="meter"]')).toBeNull();
      }
      const meters = await screen.findAllByRole('meter', {
        name: 'Working hours left',
      });
      expect(meters).toHaveLength(2);
      expect(screen.getAllByText('1 h 30 min left')).toHaveLength(2);
      expect(screen.queryByRole('meter', { name: 'Compute used' })).toBeNull();
      // Its own block: not inside the box of the run's compute line.
      for (const meter of meters) {
        const block = meter.closest('.run-daily-hours') as HTMLElement;
        expect(block).not.toBeNull();
        expect(block.querySelector('.run-compute')).toBeNull();
      }
      const mobile = container.querySelector('.run-mobile') as HTMLElement;
      expect(within(mobile).getByText('1 h 30 min left')).toBeInTheDocument();
    });

    it('shows no daily meter on an ended run', async () => {
      const fetch = mockFetch({
        [`GET /api/v1/runs/${RUN_ID}`]: () => ({
          status: 200,
          body: {
            run: {
              ...RUN,
              status: 'done',
              endedAt: new Date().toISOString(),
            },
          },
        }),
        'GET /api/v1/usage/balance': () => ({ status: 200, body: TODAY }),
      });
      renderWithProviders(<RunPage />, {
        route: `/runs/${RUN_ID}`,
        path: '/runs/:runId',
      });
      await screen.findAllByRole('heading', { name: 'Real planned run' });
      expect(screen.getAllByText('This run: 10 min').length).toBeGreaterThan(0);
      expect(screen.queryByText('1 h 30 min left')).toBeNull();
      expect(
        fetch.mock.calls.some(([u]) => String(u).includes('/usage/balance')),
      ).toBe(false);
    });
  });

  it('shows a Claude chip on a Claude run', async () => {
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({
        status: 200,
        body: { run: RUN },
      }),
    });
    renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    await screen.findAllByRole('heading', { name: 'Real planned run' });
    for (const chip of screen.getAllByTestId('provider-chip'))
      expect(chip).toHaveTextContent('Claude');
  });

  it('lists a normal run’s tasks in a popover from the task graph’s header', async () => {
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({
        status: 200,
        body: { run: RUN },
      }),
    });
    renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    const graph = (
      await screen.findByRole('heading', { name: /^Task graph/ })
    ).closest('section')!;
    fireEvent.click(
      within(graph).getByRole('button', { name: `${RUN.tasks.length} tasks` }),
    );
    const pop = screen.getByRole('dialog', { name: 'Tasks' });
    expect(
      within(pop)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toHaveLength(RUN.tasks.length);
    expect(pop).toHaveTextContent(RUN.tasks[0]!.title);
  });

  it('loads the run and draws its task graph', async () => {
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({
        status: 200,
        body: { run: RUN },
      }),
    });
    renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    expect(screen.getByText('Loading run…')).toBeInTheDocument();
    expect(
      (await screen.findAllByRole('heading', { name: 'Real planned run' }))
        .length,
    ).toBeGreaterThan(0);
    const labels = nodes().map((li) => li.textContent);
    expect(labels).toEqual([
      'Task 1, Add the cart, Done',
      'Task 2, Add checkout, Running',
      'Task 3, Add receipts, Waiting on task 1',
    ]);
    // graph-execution's renderer draws the cards, the waiting task in its own look.
    expect(document.querySelector('.ge-s-waiting')).not.toBeNull();
  });

  it('shows the decisions from the API, open ones as waiting for you', async () => {
    const decision = (over: Record<string, unknown>) => ({
      id: 'dec_1',
      taskSeq: 2,
      question: 'The spec and the code disagree.',
      outcome: 'Continue task 2 as planned.',
      by: 'arbiter',
      decidedBy: 'arbiter',
      action: 'continue_as_planned',
      summary: 'Continue task 2 as planned.',
      reasoning: 'The spec is clear.',
      createdAt: '2026-11-20T10:06:00.000Z',
      ...over,
    });
    const run = {
      ...RUN,
      tasks: [
        RUN.tasks[0],
        taskView(2, {
          title: 'Add checkout',
          state: 'escalated',
          deps: [1],
          blocked: true,
          waitingOnSeq: 2,
        }),
        taskView(3, {
          title: 'Add receipts',
          deps: [2],
          blocked: true,
          waitingOnSeq: 2,
        }),
      ],
      decisions: [
        decision({}),
        decision({
          id: 'esc_1',
          by: 'open',
          decidedBy: null,
          action: null,
          question: 'Which API version?',
          outcome: 'Waiting for your answer',
        }),
      ],
    };
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({ status: 200, body: { run } }),
    });
    renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    expect(
      await screen.findByText('The spec and the code disagree.'),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText('Continue task 2 as planned.').length,
    ).toBeGreaterThan(0);
    expect(screen.getByText('Decided by Arbiter')).toBeInTheDocument();
    expect(screen.getByText('Which API version?')).toBeInTheDocument();
    expect(screen.getByText('Waiting for you')).toBeInTheDocument();
    expect(nodes().map((li) => li.textContent)[2]).toBe(
      'Task 3, Add receipts, Waiting on task 2',
    );
  });

  it('lists the run’s pull requests from the API, linking to GitHub', async () => {
    const url = 'https://github.com/acme/api/pull/12';
    const run = {
      ...RUN,
      status: 'done',
      tasksDone: 3,
      tasks: RUN.tasks.map((t) => ({
        ...t,
        state: 'merged',
        blocked: false,
        waitingOnSeq: null,
      })),
      repos: [
        {
          ...RUN.repos[0],
          prNumber: 12,
          prUrl: url,
          prState: 'ready',
          position: 0,
          engineGraph: null,
          reviewers: [],
          reviewResults: null,
          repoSettingsPath: '/settings/repos/acme/api',
        },
      ],
      prs: [
        { repo: 'acme/api', number: 12, url, state: 'ready' },
        { repo: 'acme/web', number: null, url: null, state: 'pending' },
      ],
    };
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({ status: 200, body: { run } }),
    });
    renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    const links = await screen.findAllByRole('link', {
      name: 'acme/api pull request #12',
    });
    expect(links.length).toBeGreaterThanOrEqual(2);
    for (const a of links) {
      expect(a).toHaveAttribute('href', url);
      expect(a).toHaveAttribute('target', '_blank');
    }
    expect(screen.getAllByText('Ready for review').length).toBeGreaterThan(0);
    expect(
      screen.getAllByText('acme/web', { exact: false }).length,
    ).toBeGreaterThan(0);
  });

  describe('Demo card', () => {
    const DONE = {
      ...RUN,
      status: 'done',
      tasksDone: 3,
      endedAt: new Date().toISOString(),
      tasks: RUN.tasks.map((t) => ({
        ...t,
        state: 'merged',
        blocked: false,
        waitingOnSeq: null,
      })),
      prs: [
        {
          repo: 'acme/api',
          number: 12,
          url: 'https://github.com/acme/api/pull/12',
          state: 'ready',
        },
      ],
      activity: [],
    };
    const DEMO = {
      status: 'recorded',
      reason: null,
      detail: null,
      manifestKey: 'demo/manifest.json',
      plan: 'Shows checking out.',
      videos: [{ title: 'Check out', videoKey: 'demo/0.mp4' }],
      gifKey: 'demo/demo.gif',
      api: [],
      cli: [],
      mocked: [],
      problems: [],
    };

    it('has a See demo button on a fully done run, and #demo opens the demo in a modal', async () => {
      mockFetch({
        [`GET /api/v1/runs/${RUN_ID}`]: () => ({
          status: 200,
          body: { run: { ...DONE, demo: DEMO } },
        }),
      });
      renderWithProviders(<RunPage />, {
        route: `/runs/${RUN_ID}#demo`,
        path: '/runs/:runId',
      });
      const dialog = await screen.findByRole('dialog', { name: /^Demo/ });
      const button = screen.getByRole('button', { name: 'See demo' });
      expect(button).toHaveAttribute('id', 'demo');
      expect(document.querySelectorAll('#demo')).toHaveLength(1);
      expect(dialog.querySelector('video')).toHaveAttribute(
        'src',
        expect.stringMatching(
          new RegExp(`/api/v1/runs/${RUN_ID}/demo/videos/0$`),
        ),
      );
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.click(button);
      expect(screen.getByRole('dialog', { name: /^Demo/ })).toBeInTheDocument();
    });

    it('shows Opening PRs while wrapping up, then the Demo step while the PRs are open and the demo records', async () => {
      const wrapping = {
        ...DONE,
        status: 'opening_prs',
        endedAt: null,
        prs: [],
        activity: [
          {
            at: new Date().toISOString(),
            message: 'Packaging the changes to acme/api',
          },
        ],
      };
      mockFetch({
        [`GET /api/v1/runs/${RUN_ID}`]: () => ({
          status: 200,
          body: { run: wrapping },
        }),
      });
      const { unmount } = renderWithProviders(<RunPage />, {
        route: `/runs/${RUN_ID}`,
        path: '/runs/:runId',
      });
      const strip = await screen.findByRole('navigation', {
        name: 'Run phases',
      });
      expect(
        within(strip).getByText('Opening PRs').closest('li'),
      ).toHaveAttribute('aria-current', 'step');
      expect(within(strip).queryByText('Demo')).toBeNull();
      unmount();

      const recording = {
        ...DONE,
        status: 'opening_prs',
        endedAt: null,
        demo: {
          ...DEMO,
          status: 'recording',
          manifestKey: null,
          plan: null,
          videos: [],
          gifKey: null,
          budgetMs: 20 * 60_000,
        },
      };
      mockFetch({
        [`GET /api/v1/runs/${RUN_ID}`]: () => ({
          status: 200,
          body: { run: recording },
        }),
      });
      renderWithProviders(<RunPage />, {
        route: `/runs/${RUN_ID}`,
        path: '/runs/:runId',
      });
      const strip2 = await screen.findByRole('navigation', {
        name: 'Run phases',
      });
      expect(
        within(strip2).getByText('Opening PRs').closest('li'),
      ).toHaveAttribute('aria-current', 'step');
      fireEvent.click(screen.getByRole('button', { name: 'Recording demo…' }));
      expect(
        screen.getByRole('heading', { name: 'Recording the demo…' }),
      ).toBeInTheDocument();
      expect(
        (await screen.findAllByRole('heading', { name: 'Pull requests' }))
          .length,
      ).toBeGreaterThan(0);
    });

    it('has no Demo card when the run has no demo', async () => {
      mockFetch({
        [`GET /api/v1/runs/${RUN_ID}`]: () => ({
          status: 200,
          body: { run: { ...DONE, demo: null } },
        }),
      });
      renderWithProviders(<RunPage />, {
        route: `/runs/${RUN_ID}`,
        path: '/runs/:runId',
      });
      expect(
        (await screen.findAllByRole('heading', { name: 'Pull requests' }))
          .length,
      ).toBeGreaterThan(0);
      expect(screen.queryByRole('button', { name: /demo/i })).toBeNull();
      expect(document.getElementById('demo')).toBeNull();
    });
  });

  it('shows the Recovering view for a real recovering run, even with a question open', async () => {
    const run = {
      ...RUN,
      status: 'recovering',
      paused: true,
      openQuestionIds: [],
    };
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({ status: 200, body: { run } }),
    });
    renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    expect(
      await screen.findByText(
        "Something failed on our side. We're restarting from the last saved progress. Finished tasks are kept, and this doesn't count as a new run.",
      ),
    ).toBeInTheDocument();
  });

  it('says Waiting for the AI provider in the header pill and the mobile summary while the run waits', async () => {
    const run = {
      ...RUN,
      waitingForAiSince: new Date().toISOString(),
      aiResetsAt: null,
    };
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({ status: 200, body: { run } }),
    });
    const { container } = renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    await screen.findByRole('heading', { name: 'Waiting for the AI provider' });
    const header = container.querySelector('.run-desktop') as HTMLElement;
    expect(header.textContent).toMatch(/Waiting for the AI provider/);
    const mobile = container.querySelector('.run-mobile') as HTMLElement;
    expect(within(mobile).getByText('Waiting for the AI provider')).toBeTruthy();
    expect(container.textContent).not.toMatch(/\bRunning\b/);
  });

  it("keeps the run's own label when it isn't waiting for the AI provider", async () => {
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({
        status: 200,
        body: { run: { ...RUN, waitingForAiSince: null } },
      }),
    });
    const { container } = renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    await screen.findAllByRole('heading', { name: 'Real planned run' });
    expect(container.textContent).not.toMatch(/Waiting for the AI provider/);
  });

  describe('a sliced run', () => {
    type Listener = (e: MessageEvent<string>) => void;
    class StubEventSource {
      static instances: StubEventSource[] = [];
      listeners = new Map<string, Listener[]>();
      constructor(readonly url: string) {
        StubEventSource.instances.push(this);
      }
      addEventListener(type: string, fn: Listener) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
      }
      close() {}
      dispatch(type: string, data: unknown) {
        const e = new MessageEvent(type, { data: JSON.stringify(data) });
        for (const fn of this.listeners.get(type) ?? []) fn(e);
      }
    }
    beforeEach(() => {
      StubEventSource.instances = [];
      vi.stubGlobal('EventSource', StubEventSource);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const slice = (seq: number, parentSeq: number | null, tasks: number[]) => ({
      seq,
      title: `Slice title ${seq}`,
      summary: `What slice ${seq} shows.`,
      parentSeq,
      state: 'pending',
      tasks,
      prs: [{ repo: 'acme/api', number: null, url: null, state: null }],
      demo: null,
      engineGraphs: [],
    });

    it('shows the Slices section right after a streamed tasks_planned, in place of the task graph', async () => {
      let run: Record<string, unknown> = {
        ...RUN,
        status: 'planning',
        tasks: [],
        tasksDone: 0,
        tasksTotal: 0,
        slices: [],
      };
      mockFetch({
        [`GET /api/v1/runs/${RUN_ID}`]: () => ({ status: 200, body: { run } }),
      });
      renderWithProviders(<RunPage />, {
        route: `/runs/${RUN_ID}`,
        path: '/runs/:runId',
      });
      await screen.findAllByRole('heading', { name: 'Real planned run' });
      expect(screen.queryByRole('heading', { name: /^Slices/ })).toBeNull();

      run = {
        ...RUN,
        status: 'running',
        slices: [slice(1, null, [1]), slice(2, null, [2]), slice(3, 1, [3])],
      };
      const es = StubEventSource.instances[0]!;
      act(() =>
        es.dispatch('run_event', {
          id: 7,
          type: 'tasks.planned',
          taskId: null,
          data: { count: 3 },
          createdAt: new Date().toISOString(),
        }),
      );
      const heading = await screen.findByRole(
        'heading',
        { name: /^Slices/ },
        { timeout: 3000 },
      );
      const section = heading.closest('section')!;
      expect(
        within(section)
          .getAllByRole('heading', { level: 3 })
          .map((h) => h.textContent),
      ).toEqual(['1. Slice title 1', '3. Slice title 3', '2. Slice title 2']);
      // Nothing started yet: each slice shows only its name and "Not started", not its tasks.
      expect(within(section).getAllByText('Not started')).toHaveLength(3);
      expect(within(section).queryByText('Add checkout')).toBeNull();
      // The flat task graph is gone.
      expect(screen.queryByRole('heading', { name: /^Task graph/ })).toBeNull();
      expect(screen.queryByRole('list', { name: /^Task graph,/ })).toBeNull();
      // The phone summary still renders.
      expect(document.querySelector('.run-mobile')).not.toBeNull();
    });

    it('lists one PR per slice in Pull requests', async () => {
      const opened = (seq: number, n: number) => ({
        ...slice(seq, null, [seq]),
        state: 'passed',
        prs: [
          {
            repo: 'acme/api',
            number: n,
            url: `https://github.com/acme/api/pull/${n}`,
            state: 'ready',
          },
        ],
      });
      mockFetch({
        [`GET /api/v1/runs/${RUN_ID}`]: () => ({
          status: 200,
          body: {
            run: {
              ...RUN,
              status: 'done',
              slices: [opened(1, 21), opened(2, 22)],
            },
          },
        }),
      });
      renderWithProviders(<RunPage />, {
        route: `/runs/${RUN_ID}`,
        path: '/runs/:runId',
      });
      const prCard = (
        await screen.findAllByRole('heading', { name: 'Pull requests' })
      )[0]!.closest('section')!;
      expect(within(prCard).getByText('· slice 1')).toBeInTheDocument();
      expect(within(prCard).getByText('· slice 2')).toBeInTheDocument();
      expect(
        within(prCard).getByRole('link', { name: 'acme/api pull request #22' }),
      ).toHaveAttribute('href', 'https://github.com/acme/api/pull/22');
    });
  });

  it('offers Cancel run on a run waiting for GitHub', async () => {
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({
        status: 200,
        body: {
          run: {
            ...RUN,
            status: 'waiting_for_github',
            publishing: {
              blocked: true,
              holdUntil: '2026-11-30T10:00:00.000Z',
              reason: null,
              repo: null,
              retrying: false,
            },
          },
        },
      }),
    });
    renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    await screen.findAllByRole('heading', { name: 'Real planned run' });
    expect(
      screen.getByRole('button', { name: 'Cancel run' }),
    ).toBeInTheDocument();
  });

  it('shows a failed slice with its cause on the phone, and offers no Retry, Continue or Attempts', async () => {
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({
        status: 200,
        body: {
          run: {
            ...RUN,
            status: 'partial',
            tasks: [
              taskView(1, {
                state: 'not_done',
                failureCause: 'Tests timed out',
              }),
            ],
            slices: [
              {
                seq: 1,
                title: 'Store items',
                summary: 'Items are saved.',
                parentSeq: null,
                state: 'failed',
                failureReason: 'Task 1 failed.',
                tasks: [1],
                prs: [
                  {
                    repo: 'acme/api',
                    number: null,
                    url: null,
                    state: null,
                    publishState: null,
                    publishError: null,
                  },
                ],
                demo: null,
                engineGraphs: [],
              },
            ],
          },
        },
      }),
    });
    const { container } = renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    await screen.findAllByText('Tests timed out');
    const mobile = within(
      container.querySelector('.run-mobile') as HTMLElement,
    );
    const failed = within(
      mobile.getByRole('region', { name: 'Failed slices' }),
    );
    expect(failed.getByText('Task 1 failed.')).toBeInTheDocument();
    expect(failed.getByText('Tests timed out')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /continue/i })).toBeNull();
    expect(screen.queryByRole('region', { name: /Attempts/ })).toBeNull();
  });

  it('shows the not-found page for an unknown run', async () => {
    mockFetch({});
    renderWithProviders(<RunPage />, {
      route: '/runs/run_missing',
      path: '/runs/:runId',
    });
    expect(await screen.findByText('Page not found')).toBeInTheDocument();
  });

  it('shows the error message when loading fails', async () => {
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({
        status: 500,
        body: {
          error: { code: 'internal_error', message: 'Something broke.' },
        },
      }),
    });
    renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Something broke.',
    );
  });

  it('shows not found for the old sample run and its ?preview= link, with no request for mock data', async () => {
    mockFetch({});
    renderWithProviders(<RunPage />, {
      route: '/runs/run_7f3c2a91?preview=failed',
      path: '/runs/:runId',
    });
    expect(await screen.findByText('Page not found')).toBeInTheDocument();
    expect(
      screen.queryByRole('navigation', { name: 'Preview run states' }),
    ).toBeNull();
  });

  describe('at phone width', () => {
    const original = window.matchMedia;
    beforeEach(() => {
      window.matchMedia = ((q: string) => ({
        matches: true,
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      })) as unknown as typeof window.matchMedia;
    });
    afterEach(() => {
      window.matchMedia = original;
    });

    const mobileRun = {
      ...RUN,
      tasksDone: 2,
      tasksTotal: 5,
      activity: [
        { at: '2026-11-20T10:00:00.000Z', message: 'Started the agents' },
      ],
      tasks: [
        taskView(1, { state: 'merged' }),
        taskView(2, { state: 'merged' }),
        taskView(3, {
          state: 'validating',
          title: 'Add checkout',
          step: 'Running the checks round 1',
        }),
        taskView(4, { deps: [3], blocked: true, waitingOnSeq: 3 }),
        taskView(5, { deps: [3] }),
      ],
    };

    async function renderMobile() {
      mockFetch({
        [`GET /api/v1/runs/${RUN_ID}`]: () => ({
          status: 200,
          body: { run: mobileRun },
        }),
      });
      const view = renderWithProviders(<RunPage />, {
        route: `/runs/${RUN_ID}`,
        path: '/runs/:runId',
      });
      await screen.findAllByRole('heading', { name: 'Real planned run' });
      return view.container.querySelector('.run-mobile') as HTMLElement;
    }

    it('shows the phase and the merged count', async () => {
      const mobile = await renderMobile();
      expect(
        within(mobile).getByText('Building · 2/5 tasks'),
      ).toBeInTheDocument();
    });

    it('shows the step of an in-progress task', async () => {
      const mobile = await renderMobile();
      expect(
        within(mobile).getByText('Running the checks round 1'),
      ).toBeInTheDocument();
    });

    it('renders the Activity feed once, after the task list', async () => {
      const mobile = await renderMobile();
      expect(
        screen.getAllByRole('heading', { name: /^Activity/ }),
      ).toHaveLength(1);
      const tasks = mobile.querySelector('#mTasks')!;
      const feed = within(mobile).getByRole('heading', { name: /^Activity/ });
      expect(
        tasks.compareDocumentPosition(feed) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });
  });

  describe('page actions', () => {
    const PHONE = '(max-width: 599px)';
    const RAIL = '(min-width: 600px) and (pointer: coarse)';
    const listeners = new Set<() => void>();
    let on: string[] = [];
    const stubMedia = (q: string[]) => {
      on = q;
      vi.stubGlobal('matchMedia', (query: string) => ({
        get matches() {
          return on.includes(query);
        },
        media: query,
        addEventListener: (_: string, l: () => void) => listeners.add(l),
        removeEventListener: (_: string, l: () => void) => listeners.delete(l),
      }));
    };
    afterEach(() => {
      vi.unstubAllGlobals();
      listeners.clear();
    });

    function Probe() {
      const list = usePageActionsList();
      return (
        <ul data-testid="actions">
          {list.map((a) => (
            <li key={a.id} data-kind={a.kind ?? 'default'}>
              <button type="button" onClick={a.onSelect}>
                {a.id}
              </button>
            </li>
          ))}
        </ul>
      );
    }

    function renderRun(
      run: Record<string, unknown>,
      questions: unknown[] = [],
    ) {
      mockFetch({
        [`GET /api/v1/runs/${RUN_ID}`]: () => ({
          status: 200,
          body: { run: { ...RUN, ...run } },
        }),
        [`GET /api/v1/runs/${RUN_ID}/questions`]: () => ({
          status: 200,
          body: { questions },
        }),
      });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const router = createMemoryRouter(
        [
          {
            path: '/runs/:runId',
            element: (
              <PageActionsProvider>
                <Probe />
                <RunPage />
              </PageActionsProvider>
            ),
          },
        ],
        { initialEntries: [`/runs/${RUN_ID}`] },
      );
      return render(
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );
    }
    const ids = () =>
      within(screen.getByTestId('actions'))
        .queryAllByRole('listitem')
        .map((li) => [li.textContent, li.getAttribute('data-kind')]);

    it('registers no Continue or Retry action on an ended run, and no inline Continue button', async () => {
      stubMedia([RAIL]);
      const { unmount } = renderRun({
        status: 'partial',
        endedAt: new Date().toISOString(),
      });
      await screen.findAllByRole('heading', { name: 'Real planned run' });
      expect(ids().map(([id]) => id)).toEqual(['run-delete']);
      unmount();

      stubMedia([]);
      renderRun({ status: 'partial', endedAt: new Date().toISOString() });
      await screen.findAllByRole('heading', { name: 'Real planned run' });
      expect(screen.queryByRole('button', { name: 'Continue run' })).toBeNull();
    });

    it('makes Answer primary when a question waits', async () => {
      stubMedia([RAIL]);
      renderRun(
        {
          status: 'partial',
          endedAt: new Date().toISOString(),
          needsInput: true,
        },
        [
          {
            id: 'q_1',
            runId: RUN_ID,
            runTitle: 'Real planned run',
            kind: 'escalation',
            status: 'open',
            prompt: 'Which way?',
            reason: null,
            evidence: null,
            options: [],
            recommendationReason: null,
            taskSeq: 2,
            blocksTaskSeqs: [],
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            createdAt: new Date().toISOString(),
            answer: null,
            parentQuestionId: null,
            followUpId: null,
            url: 'http://app.test/q',
          },
        ],
      );
      await screen.findAllByRole('heading', { name: 'Real planned run' });
      await screen.findByRole('button', { name: 'run-answer' });
      const list = ids();
      expect(list[list.length - 1]).toEqual(['run-answer', 'primary']);
      expect(list.map(([id]) => id)).not.toContain('run-continue');
    });

    it('offers Delete on an ended run and asks to confirm', async () => {
      stubMedia([RAIL]);
      renderRun({ status: 'cancelled', endedAt: new Date().toISOString() });
      await screen.findAllByRole('heading', { name: 'Real planned run' });
      await userEvent.click(screen.getByRole('button', { name: 'run-delete' }));
      expect(screen.getByRole('alertdialog')).toHaveTextContent(
        /Delete this run/,
      );
    });

    it('keeps the task panel tab when the layout goes from rail to phone', async () => {
      stubMedia([RAIL]);
      renderRun({});
      await screen.findAllByRole('heading', { name: 'Real planned run' });
      await userEvent.click(screen.getByRole('tab', { name: 'Diff stats' }));
      expect(screen.getByRole('tab', { name: 'Diff stats' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      act(() => {
        on = [PHONE];
        listeners.forEach((l) => l());
      });
      expect(
        screen.getByRole('tab', { name: 'Diff stats', hidden: true }),
      ).toHaveAttribute('aria-selected', 'true');
    });
  });
});

describe('RunPage graph clicks', () => {
  const GRAPH = {
    nodes: [
      { id: '1', title: 'one', status: 'merged' },
      { id: '2', title: 'two', status: 'running' },
      { id: '3', title: 'three', status: 'pending' },
      { id: '@gate', title: 'validate', status: 'pending' },
      { id: '@reviewer', title: 'code reviewer', status: 'pending' },
      { id: '@security', title: 'security', status: 'running' },
    ],
    edges: [
      { from: '3', to: '@gate' },
      { from: '@gate', to: '@reviewer' },
      { from: '@gate', to: '@security' },
    ],
  };
  const withReviewers = (over: Record<string, unknown> = {}) => ({
    ...RUN,
    repos: [
      {
        ...RUN.repos[0]!,
        engineGraph: GRAPH,
        reviewers: [
          {
            id: 'code',
            nodeId: '@reviewer',
            name: 'Code review',
            block: 'block',
          },
          {
            id: 'rev_1',
            nodeId: '@security',
            name: 'Security',
            block: 'advice',
          },
        ],
        reviewResults: [
          {
            id: 'rev_1',
            name: 'Security',
            block: 'advice',
            status: 'reviewed',
            summary: null,
            findings: [
              { id: 'f1', severity: 'major', description: 'Token is logged' },
            ],
          },
        ],
        ...over,
      },
    ],
  });
  const click = (id: string) => act(() => graphs.options.at(-1)!.onSelect!(id));
  const open = async (run: unknown) => {
    graphs.options.length = 0;
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({ status: 200, body: { run } }),
    });
    renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    await screen.findAllByRole('heading', { name: 'Real planned run' });
  };
  const aside = () =>
    screen.getByRole('complementary', { name: 'Task details' });

  it('opens a reviewer, a task, ignores validate, and Follow the run goes back', async () => {
    await open(withReviewers());
    // Automatic: the running task.
    expect(within(aside()).getByText('Add checkout')).toBeInTheDocument();
    click('r0:@security');
    expect(
      within(aside()).getByRole('heading', { name: 'Security' }),
    ).toBeInTheDocument();
    expect(within(aside()).getByText('Token is logged')).toBeInTheDocument();
    expect(
      within(aside()).getByRole('link', { name: /Edit reviewers/ }),
    ).toHaveAttribute('href', '/settings/repos/acme/api#reviewers');
    // The graph stays mounted, so the user's pan and zoom survive a click.
    expect(graphs.options).toHaveLength(1);
    click('r0:@gate');
    expect(graphs.options).toHaveLength(1);
    expect(
      within(aside()).getByRole('heading', { name: 'Security' }),
    ).toBeInTheDocument();
    click('1');
    expect(within(aside()).getByText('Add the cart')).toBeInTheDocument();
    expect(
      within(aside()).queryByRole('heading', { name: 'Security' }),
    ).toBeNull();
    fireEvent.click(
      within(aside()).getByRole('button', { name: 'Follow the run' }),
    );
    expect(within(aside()).getByText('Add checkout')).toBeInTheDocument();
    expect(
      within(aside()).queryByRole('button', { name: 'Follow the run' }),
    ).toBeNull();
  });

  it('opens "Code review" with no tag for a built-in reviewer', async () => {
    await open(
      withReviewers({
        reviewers: [
          {
            id: 'code',
            nodeId: '@reviewer',
            name: 'Code review',
            block: 'block',
          },
        ],
        reviewResults: null,
      }),
    );
    click('r0:@reviewer');
    expect(
      within(aside()).getByRole('heading', { name: 'Code review' }),
    ).toBeInTheDocument();
    expect(within(aside()).queryByText('Can block')).toBeNull();
    expect(within(aside()).queryByText('Advice only')).toBeNull();
  });
});

describe('RunPage PR count label', () => {
  const slice = (seq: number) => ({
    seq,
    title: `Slice title ${seq}`,
    summary: `What slice ${seq} shows.`,
    parentSeq: null,
    state: 'pending',
    tasks: [seq],
    prs: [{ repo: 'acme/api', number: null, url: null, state: null }],
    demo: null,
    engineGraphs: [],
  });

  const renderRun = async (run: Record<string, unknown>) => {
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({ status: 200, body: { run } }),
    });
    const { container } = renderWithProviders(<RunPage />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    await screen.findAllByRole('heading', { name: 'Real planned run' });
    return container.querySelector('#run-header') as HTMLElement;
  };

  it('shows "One PR" in the header of a planned run with no slices, and no Slices section', async () => {
    const header = await renderRun({ ...RUN, slices: null });
    expect(within(header).getByText('One PR')).toHaveClass('pill', 'tone-neu');
    expect(within(header).queryByText(/stacked PRs/)).toBeNull();
    expect(screen.queryByRole('heading', { name: /^Slices/ })).toBeNull();
  });

  it('shows "3 stacked PRs" in the header of a run with three slices', async () => {
    const header = await renderRun({
      ...RUN,
      slices: [slice(1), slice(2), slice(3)],
    });
    expect(within(header).getByText('3 stacked PRs')).toBeInTheDocument();
    expect(within(header).queryByText('One PR')).toBeNull();
  });

  it('shows no PR label before the run has a plan', async () => {
    const header = await renderRun({
      ...RUN,
      status: 'planning',
      tasks: [],
      tasksDone: 0,
      tasksTotal: 0,
      slices: null,
    });
    expect(header).not.toBeNull();
    expect(within(header).queryByText('One PR')).toBeNull();
    expect(within(header).queryByText(/stacked PRs/)).toBeNull();
  });
});
