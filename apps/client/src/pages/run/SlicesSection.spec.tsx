import type { RunDetail, SliceView } from '@graph-execution-cloud/contracts';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { toClientRun } from '../../api/runs';
import { renderWithProviders } from '../../test/render';
import { SlicesSection, skippedText } from './SlicesSection';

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

const task = (seq: number, title: string, state: string) => ({
  id: `task_0192f00000007000000000000000000${seq}`,
  seq,
  engineTaskId: String(seq),
  title,
  repo: 'acme/api',
  state,
  blocked: false,
  waitingOnSeq: null,
  deps: [],
  activity: null,
  summary: null,
  linesAdded: 0,
  linesDeleted: 0,
  startedAt: null,
  finishedAt: null,
  failureCause: null,
});

const DEMO = {
  status: 'recorded',
  reason: null,
  detail: null,
  manifestKey: 'demo/s2/manifest.json',
  plan: 'Shows the items page.',
  videos: [{ title: 'List items', videoKey: 'demo/s2/0.mp4' }],
  gifKey: 'demo/s2/demo.gif',
  api: [],
  cli: [],
  mocked: [],
  problems: [],
};

const SLICES = [
  {
    seq: 1,
    title: 'Store items',
    summary: 'Items are saved and listed by the API.',
    parentSeq: null,
    state: 'failed',
    reason: 'A must test case failed.',
    failureReason: null,
    tasks: [1, 2],
    prs: [
      {
        repo: 'acme/api',
        number: 11,
        url: 'https://github.com/acme/api/pull/11',
        state: 'draft',
        publishState: null,
        publishError: null,
      },
    ],
    demo: null,
    waitingForSandbox: false,
    engineGraphs: [],
  },
  {
    seq: 2,
    title: 'Export items',
    summary: 'Items export as CSV.',
    parentSeq: null,
    state: 'passed',
    failureReason: null,
    tasks: [3],
    prs: [
      {
        repo: 'acme/api',
        number: 12,
        url: 'https://github.com/acme/api/pull/12',
        state: 'ready',
        publishState: null,
        publishError: null,
      },
    ],
    demo: DEMO,
    waitingForSandbox: false,
    engineGraphs: [],
  },
  {
    seq: 3,
    title: 'Items page',
    summary: 'The web app lists and adds items.',
    parentSeq: 1,
    state: 'skipped',
    reason: "Slice 1 didn't finish.",
    failureReason: null,
    tasks: [4],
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
    waitingForSandbox: false,
    engineGraphs: [],
  },
] as SliceView[];

const RUN = {
  id: RUN_ID,
  title: 'Items',
  status: 'partial',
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
  tasksDone: 3,
  tasksTotal: 4,
  needsInput: false,
  firstOpenQuestionId: null,
  paused: false,
  compute: { usedMs: 0, counting: false },
  createdAt: new Date().toISOString(),
  endedAt: new Date().toISOString(),
  url: `http://app.test/runs/${RUN_ID}`,
  refunded: false,
  prdPath: null,
  autonomy: 'ask',
  taskApproval: false,
  slicePrs: true,
  prSize: 'smaller',
  accessMode: 'api_key',
  provider: 'claude',
  branch: 'gx/run_c3',
  signInUrl: null,
  signInExpiresAt: null,
  signIn: null,
  tasks: [
    task(1, 'Add the items table', 'merged'),
    task(2, 'Add the items API', 'merged'),
    task(3, 'Add the CSV export', 'merged'),
    task(4, 'Add the items page', 'not_started'),
  ],
  decisions: [],
  openQuestionIds: [],
  prs: [{ repo: 'acme/api', number: null, url: null, state: 'pending' }],
  end: null,
  activity: [],
  demo: null,
  slices: SLICES,
  publishing: { blocked: false, holdUntil: null, reason: null, repo: null, retrying: false },
  resumableUntil: null,
  waitingForAiSince: null,
  aiResetsAt: null,
  queuePosition: null,
} as RunDetail;

const sliceNode = (seq: number) =>
  document.querySelector<HTMLElement>(`li.slice-node[data-slice="${seq}"]`)!;

describe('SlicesSection', () => {
  it.each([
    ['cancelled', 'Stopped'],
    ['running', 'Running'],
  ] as const)('a slice left building shows on a %s run as %s', (status, label) => {
    const slices = SLICES.map((s) =>
      s.seq === 2 ? { ...s, state: 'running' as const } : s,
    );
    renderWithProviders(
      <SlicesSection run={toClientRun({ ...RUN, status })} slices={slices} />,
    );
    const two = within(sliceNode(2).querySelector('article')!);
    expect(two.getByText(label)).toBeInTheDocument();
  });

  it('draws the 3-slice forest with slice 3 indented under slice 1', () => {
    renderWithProviders(
      <SlicesSection run={toClientRun(RUN)} slices={SLICES} />,
    );
    const section = screen.getByRole('region', { name: /^Slices/ });
    expect(within(section).getByText('· 1 / 3 passed')).toBeInTheDocument();
    const titles = within(section)
      .getAllByRole('heading', { level: 3 })
      .map((h) => h.textContent);
    expect(titles).toEqual([
      '1. Store items',
      '3. Items page',
      '2. Export items',
    ]);

    // Slice 3 sits in slice 1's nested (indented) list; slices 1 and 2 are roots.
    const s3 = sliceNode(3);
    expect(sliceNode(1).contains(s3)).toBe(true);
    expect(s3.closest('ul')).toHaveClass('slice-children');
    expect(sliceNode(1).closest('ul')).not.toHaveClass('slice-children');
    expect(sliceNode(2).closest('ul')).not.toHaveClass('slice-children');
    expect(sliceNode(2).contains(s3)).toBe(false);

    const one = within(sliceNode(1).querySelector('article')!);
    expect(one.getByText('Failed')).toBeInTheDocument();
    // Its summary and tasks are in the Tasks popover, not on the card.
    expect(
      one.queryByText('Items are saved and listed by the API.'),
    ).toBeNull();
    expect(one.queryByRole('list', { name: 'Slice 1 tasks' })).toBeNull();
    fireEvent.click(one.getByRole('button', { name: '2 tasks' }));
    const pop = within(screen.getByRole('dialog', { name: 'Slice 1 tasks' }));
    expect(
      pop.getByText('Items are saved and listed by the API.'),
    ).toBeInTheDocument();
    const tasks = within(pop.getByRole('list', { name: 'Slice 1 tasks' }));
    expect(tasks.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      '1Add the items tableDone',
      '2Add the items APIDone',
    ]);
    // A started slice draws its graph; a skipped one doesn't.
    expect(
      one.getByRole('group', { name: 'Slice 1 graph on acme/api' }),
    ).toBeInTheDocument();
    expect(
      within(sliceNode(3).querySelector('article')!).queryByRole('group'),
    ).toBeNull();
  });

  it("lists a failed slice's failed tasks with their cause", () => {
    const failedRun = {
      ...RUN,
      tasks: [
        {
          ...task(1, 'Add the items table', 'not_done'),
          failureCause: 'Fake failure',
        },
        task(2, 'Add the items API', 'not_done'),
        task(3, 'Add the CSV export', 'merged'),
        task(4, 'Add the items page', 'not_started'),
      ],
    } as RunDetail;
    const slices = [
      { ...SLICES[0]!, failureReason: 'Task 1 failed.' },
      ...SLICES.slice(1),
    ];
    renderWithProviders(
      <SlicesSection run={toClientRun(failedRun)} slices={slices} />,
    );
    const one = within(sliceNode(1).querySelector('article')!);
    expect(one.getByText('Task 1 failed.')).toBeInTheDocument();
    const failed = within(
      one.getByRole('list', { name: 'Slice 1 failed tasks' }),
    );
    const items = failed.getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      'T1: Fake failure',
      "T2: The engine didn't say why.",
    ]);
    expect(within(items[0]!).queryByText(/retry/i)).toBeNull();
    // A passed slice lists no failures.
    expect(
      within(sliceNode(2)).queryByRole('list', { name: /failed tasks/ }),
    ).toBeNull();
  });

  it('says why a slice was skipped and gives it no PR', () => {
    renderWithProviders(
      <SlicesSection run={toClientRun(RUN)} slices={SLICES} />,
    );
    const three = within(sliceNode(3));
    expect(three.getByText('Skipped')).toBeInTheDocument();
    expect(
      three.getByText("Skipped: slice 1 didn't finish."),
    ).toBeInTheDocument();
    expect(three.queryByRole('link')).toBeNull();
    expect(skippedText({ ...SLICES[2]!, reason: undefined })).toBe(
      "Skipped: slice 1 didn't finish.",
    );
  });

  it('says "GitHub is having trouble, retrying" on a slice whose publish is retrying, and only there', () => {
    const slices = SLICES.map((sl) =>
      sl.seq === 2
        ? {
            ...sl,
            prs: sl.prs.map((p) => ({
              ...p,
              url: null,
              number: null,
              publishState: 'retrying' as const,
            })),
          }
        : sl,
    );
    renderWithProviders(
      <SlicesSection run={toClientRun({ ...RUN, slices })} slices={slices} />,
    );
    expect(
      within(sliceNode(2).querySelector('article')!).getByRole('status'),
    ).toHaveTextContent('GitHub is having trouble, retrying');
    expect(
      within(sliceNode(1).querySelector('article')!).queryByRole('status'),
    ).toBeNull();
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
  });

  it('says "Waiting for a free sandbox" on a slice waiting for a sandbox, and only there', () => {
    const slices = SLICES.map((sl) =>
      sl.seq === 2
        ? { ...sl, state: 'pending' as const, waitingForSandbox: true }
        : sl,
    );
    renderWithProviders(
      <SlicesSection run={toClientRun({ ...RUN, slices })} slices={slices} />,
    );
    expect(
      within(sliceNode(2).querySelector('article')!).getByRole('status'),
    ).toHaveTextContent('Waiting for a free sandbox');
    expect(
      within(sliceNode(1).querySelector('article')!).queryByText(
        'Waiting for a free sandbox',
      ),
    ).toBeNull();
  });

  it('links each open PR with its state', () => {
    renderWithProviders(
      <SlicesSection run={toClientRun(RUN)} slices={SLICES} />,
    );
    const one = within(sliceNode(1).querySelector('article')!);
    expect(
      one.getByRole('link', { name: 'acme/api pull request #11' }),
    ).toHaveAttribute('href', 'https://github.com/acme/api/pull/11');
    expect(one.getByText('Draft')).toBeInTheDocument();
    const two = within(sliceNode(2));
    expect(
      two.getByRole('link', { name: 'acme/api pull request #12' }),
    ).toHaveAttribute('href', 'https://github.com/acme/api/pull/12');
    expect(two.getByText('Ready for review')).toBeInTheDocument();
  });

  it("shows a slice's own demo, playing the slice's videos", () => {
    renderWithProviders(
      <SlicesSection run={toClientRun(RUN)} slices={SLICES} />,
    );
    const button = document.getElementById('demo-s2')!;
    expect(sliceNode(2).contains(button)).toBe(true);
    expect(button).toHaveTextContent('See demo');
    expect(document.querySelector('video')).toBeNull();
    fireEvent.click(button);
    const demo = screen.getByRole('dialog', { name: /^Slice 2 demo/ });
    expect(within(demo).getByText('Recorded')).toBeInTheDocument();
    expect(demo.querySelector('video')).toHaveAttribute(
      'src',
      expect.stringMatching(
        new RegExp(`/api/v1/runs/${RUN_ID}/slices/2/demo/videos/0$`),
      ),
    );
    expect(document.querySelectorAll('.demo-card')).toHaveLength(1);
  });

  it('draws one engine graph per repo of a started slice', () => {
    const graph = { nodes: [], edges: [] };
    const two = {
      ...SLICES[1]!,
      prs: [
        ...SLICES[1]!.prs,
        { repo: 'acme/web', number: null, url: null, state: null },
      ],
      engineGraphs: [
        { repo: 'acme/api', graph, reviewers: [], reviewResults: null },
      ],
    } as SliceView;
    renderWithProviders(
      <SlicesSection run={toClientRun(RUN)} slices={[two]} />,
    );
    expect(
      screen.getByRole('group', { name: 'Slice 2 graph on acme/api' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('group', { name: 'Slice 2 graph on acme/web' }),
    ).toBeInTheDocument();
    expect(screen.getAllByTestId('engine-graph')).toHaveLength(2);
  });
  it('shows only the name and "Not started" for a slice that hasn\'t started', () => {
    const pending = {
      ...SLICES[0]!,
      state: 'pending',
      engineGraphs: [],
    } as SliceView;
    renderWithProviders(
      <SlicesSection run={toClientRun(RUN)} slices={[pending]} />,
    );
    const card = within(sliceNode(pending.seq).querySelector('article')!);
    expect(card.getByRole('heading', { level: 3 })).toHaveTextContent(
      pending.title,
    );
    expect(card.getByText('Not started')).toBeInTheDocument();
    expect(card.queryByText(pending.summary)).toBeNull();
    expect(card.queryByRole('button')).toBeNull();
    expect(card.queryByRole('group')).toBeNull();
  });
});

describe('SlicesSection graph clicks', () => {
  it('passes the slice seq and the slice’s own reviewers to the handlers', () => {
    graphs.options.length = 0;
    const slice = {
      ...SLICES[1]!,
      engineGraphs: [
        {
          repo: 'acme/api',
          graph: { nodes: [], edges: [] },
          reviewers: [
            { id: 'rev_9', nodeId: '@rev_9', name: 'Perf', block: 'advice' },
          ],
          reviewResults: null,
        },
      ],
    } as SliceView;
    const onSelectReviewer = vi.fn();
    renderWithProviders(
      <SlicesSection
        run={toClientRun(RUN)}
        slices={[slice]}
        pin={{
          kind: 'reviewer',
          repo: 'acme/api',
          reviewerId: 'rev_9',
          sliceSeq: 2,
        }}
        onSelectReviewer={onSelectReviewer}
      />,
    );
    const o = graphs.options.at(-1)! as {
      onSelect: (id: string) => void;
      selectedId?: string;
    };
    expect(o.selectedId).toBe('r0:@rev_9');
    act(() => o.onSelect('r0:@rev_9'));
    expect(onSelectReviewer).toHaveBeenCalledWith({
      repo: 'acme/api',
      reviewerId: 'rev_9',
      sliceSeq: 2,
    });
  });
});
