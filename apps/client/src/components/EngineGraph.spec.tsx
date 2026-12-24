import { act, render } from '@testing-library/react';
import type { EngineGraph as EngineGraphData } from '@graph-execution-cloud/contracts';
import type { RepoRef, Task } from '../data/types';
import { EngineGraph, resolveGraphClick, toGraphData } from './EngineGraph';

const mounted = vi.hoisted(() => ({
  options: [] as { onSelect?: (id: string) => void; selectedId?: string }[],
}));
vi.mock('graph-execution/graph', async (orig) => {
  const actual = await orig<typeof import('graph-execution/graph')>();
  return {
    ...actual,
    mountGraph: (
      host: HTMLElement,
      o: Parameters<typeof actual.mountGraph>[1],
    ) => {
      mounted.options.push(o ?? {});
      return actual.mountGraph(host, o);
    },
  };
});

const task = (over: Partial<Task>): Task =>
  ({
    id: 1,
    title: 'T',
    state: 'not_started',
    deps: [],
    provider: 'claude',
    activity: '',
    summary: '',
    ...over,
  }) as Task;

describe('toGraphData', () => {
  it('maps our states, waiting tasks and blocked edges to graph-execution’s', () => {
    const data = toGraphData(
      [
        task({
          id: 1,
          state: 'merged',
          startedAtMs: 1000,
          finishedAtMs: 5000,
          diff: { added: 3, deleted: 1, files: [] },
        }),
        task({ id: 2, state: 'escalated', deps: [1], startedAtMs: 2000 }),
        task({
          id: 3,
          state: 'not_started',
          deps: [2],
          blocked: true,
          waitingOn: 2,
        }),
        task({ id: 4, state: 'not_started' }),
      ],
      [],
      10_000,
    );
    expect(data.nodes.map((n) => [n.id, n.status, n.detail ?? null])).toEqual([
      ['1', 'merged', null],
      ['2', 'escalated', 'needs decision'],
      ['3', 'waiting', 'waiting on #2'],
      ['4', 'pending', null],
    ]);
    expect(data.nodes[0]).toMatchObject({
      startedAt: 1000,
      endedAt: 5000,
      changes: { added: 3, deleted: 1 },
    });
    expect(data.nodes[1]).toMatchObject({ startedAt: 2000 });
    expect(data.nodes[1]!.endedAt).toBeUndefined();
    expect(data.edges).toEqual([
      { from: '1', to: '2', blocked: false },
      { from: '2', to: '3', blocked: true },
    ]);
  });

  it('starts a sample task’s timer from its elapsed text', () => {
    const [running, done] = toGraphData(
      [
        task({ id: 1, state: 'running', elapsed: '1:05' }),
        task({ id: 2, state: 'merged', elapsed: '2:00' }),
      ],
      [],
      100_000,
    ).nodes;
    expect(running).toMatchObject({ startedAt: 35_000 });
    expect(running!.endedAt).toBeUndefined();
    expect(done).toMatchObject({ startedAt: -20_000, endedAt: 100_000 });
  });
});

/** Like the fake engine's graph: the repo's tasks (engine ids `e1`…), then its pipeline after the leaves. */
function fakeGraph(
  leaves: string[],
  taskIds: string[],
  extra: Partial<EngineGraphData> = {},
): EngineGraphData {
  return {
    nodes: [
      ...taskIds.map((id) => ({
        id,
        title: `engine ${id}`,
        status: 'running',
      })),
      { id: '@gate', title: 'validate', status: 'pending' },
      { id: '@reviewer', title: 'code reviewer', status: 'pending' },
      { id: '@tester', title: 'live tester', status: 'pending' },
      { id: '@fixer', title: 'fixer', status: 'pending' },
      { id: '@merge', title: 'result branch', status: 'pending' },
      ...(extra.nodes ?? []),
    ],
    edges: [
      { from: 'e1', to: 'e2' },
      { from: 'e1', to: 'e3' },
      ...leaves.map((from) => ({ from, to: '@gate' })),
      { from: '@gate', to: '@reviewer' },
      { from: '@gate', to: '@tester' },
      { from: '@reviewer', to: '@fixer' },
      { from: '@tester', to: '@fixer' },
      { from: '@fixer', to: '@merge' },
      ...(extra.edges ?? []),
    ],
  };
}

const repoTasks = (repo: string, base = 0) => [
  task({ id: base + 1, title: 'Model', repo, engineTaskId: 'e1' }),
  task({
    id: base + 2,
    title: 'API',
    repo,
    engineTaskId: 'e2',
    deps: [base + 1],
  }),
  task({
    id: base + 3,
    title: 'UI',
    repo,
    engineTaskId: 'e3',
    deps: [base + 1],
  }),
];

const repo = (
  name: string,
  position: number,
  engineGraph: EngineGraphData | null,
): RepoRef => ({
  name,
  base: 'main',
  position,
  engineGraph,
});

describe('toGraphData with engine graphs', () => {
  it('adds the engine pipeline after the leaf tasks, prefixed by the repo position', () => {
    const data = toGraphData(
      repoTasks('acme/api'),
      [repo('acme/api', 0, fakeGraph(['e2', 'e3'], ['e1', 'e2', 'e3']))],
      0,
    );
    expect(data.nodes.map((n) => [n.id, n.title])).toEqual([
      ['1', 'Model'],
      ['2', 'API'],
      ['3', 'UI'],
      ['r0:@gate', 'validate'],
      ['r0:@reviewer', 'code reviewer'],
      ['r0:@tester', 'live tester'],
      ['r0:@fixer', 'fixer'],
      ['r0:@merge', 'result branch'],
    ]);
    expect(data.edges.map((e) => `${e.from}>${e.to}`)).toEqual([
      '1>2',
      '1>3',
      '2>r0:@gate',
      '3>r0:@gate',
      'r0:@gate>r0:@reviewer',
      'r0:@gate>r0:@tester',
      'r0:@reviewer>r0:@fixer',
      'r0:@tester>r0:@fixer',
      'r0:@fixer>r0:@merge',
    ]);
  });

  it('draws any other engine node and its edges as sent', () => {
    const graph = fakeGraph(['e2', 'e3'], ['e1', 'e2', 'e3'], {
      nodes: [{ id: '@security', title: 'security review', status: 'running' }],
      edges: [
        { from: '@gate', to: '@security' },
        { from: '@security', to: '@fixer' },
      ],
    });
    const data = toGraphData(
      repoTasks('acme/api'),
      [repo('acme/api', 0, graph)],
      0,
    );
    expect(data.nodes).toContainEqual(
      expect.objectContaining({
        id: 'r0:@security',
        title: 'security review',
        status: 'running',
      }),
    );
    expect(data.edges).toEqual(
      expect.arrayContaining([
        { from: 'r0:@gate', to: 'r0:@security' },
        { from: 'r0:@security', to: 'r0:@fixer' },
      ]),
    );
  });

  it('draws a status the renderer doesn’t know as pending, with the status as its detail', () => {
    const graph = fakeGraph([], [], {
      nodes: [{ id: '@think', title: 'planner', status: 'thinking' }],
    });
    const node = toGraphData([], [repo('acme/api', 0, graph)], 0).nodes.find(
      (n) => n.id === 'r0:@think',
    );
    expect(node).toMatchObject({ status: 'pending', detail: 'thinking' });
  });

  it('gives each repo its own pipeline, titled with the repo’s short name', () => {
    const data = toGraphData(
      [...repoTasks('acme/api'), ...repoTasks('acme/web', 3)],
      [
        repo('acme/api', 0, fakeGraph(['e2', 'e3'], ['e1', 'e2', 'e3'])),
        repo('acme/web', 1, fakeGraph(['e2', 'e3'], ['e1', 'e2', 'e3'])),
      ],
      0,
    );
    const titles = Object.fromEntries(data.nodes.map((n) => [n.id, n.title]));
    expect(titles['r0:@gate']).toBe('validate · api');
    expect(titles['r1:@gate']).toBe('validate · web');
    expect(titles['4']).toBe('Model');
    expect(data.edges).toEqual(
      expect.arrayContaining([
        { from: '2', to: 'r0:@gate' },
        { from: '6', to: 'r1:@gate' },
        { from: '4', to: '5', blocked: false },
        { from: 'r1:@fixer', to: 'r1:@merge' },
      ]),
    );
    expect(data.edges).not.toContainEqual(
      expect.objectContaining({ from: '5', to: 'r0:@gate' }),
    );
  });

  it('draws only the tasks while a repo has no engine graph', () => {
    const tasks = repoTasks('acme/api');
    expect(toGraphData(tasks, [repo('acme/api', 0, null)], 0)).toEqual(
      toGraphData(tasks, [], 0),
    );
    expect(
      toGraphData(tasks, [repo('acme/api', 0, null)], 0).nodes,
    ).toHaveLength(3);
  });

  it('keeps a running engine node’s start, so its timer shows', () => {
    const graph = fakeGraph([], [], {
      nodes: [
        { id: '@lint', title: 'lint', status: 'running', startedAt: 1234 },
      ],
    });
    const node = toGraphData([], [repo('acme/api', 0, graph)], 0).nodes.find(
      (n) => n.id === 'r0:@lint',
    );
    expect(node).toMatchObject({ status: 'running', startedAt: 1234 });
    expect(node!.endedAt).toBeUndefined();
  });
});

describe('EngineGraph', () => {
  afterEach(() => vi.useRealTimers());

  it('draws cards whose running timer ticks every second, and cleans up', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-11-20T12:00:00Z'));
    const start = Date.now();
    const { container, unmount } = render(
      <EngineGraph
        tasks={[
          task({
            id: 1,
            title: 'Build it',
            state: 'running',
            startedAtMs: start - 5_000,
          }),
        ]}
      />,
    );
    expect(container.querySelector('.ge-s-running')).not.toBeNull();
    expect(container.querySelector('.ge-clickable')).not.toBeNull();
    const timer = () => container.querySelector('[data-start]')?.textContent;
    expect(timer()).toBe('0:05');
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(timer()).toBe('0:08');
    unmount();
    expect(container.querySelector('.ge-canvas')).toBeNull();
  });

  it('draws the repo’s pipeline below the tasks, and its running step’s timer ticks', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-11-20T12:00:00Z'));
    const graph = fakeGraph(['e1'], ['e1'], {});
    graph.nodes = graph.nodes.map((n) =>
      n.id === '@gate'
        ? { ...n, status: 'running', startedAt: Date.now() - 2_000 }
        : n,
    );
    graph.edges = graph.edges.filter(
      (e) => e.from !== 'e1' || e.to === '@gate',
    );
    const tasks = [
      task({
        id: 1,
        title: 'Build it',
        state: 'merged',
        repo: 'acme/api',
        engineTaskId: 'e1',
      }),
    ];
    const { container, rerender } = render(
      <EngineGraph tasks={tasks} repos={[repo('acme/api', 0, null)]} />,
    );
    expect(container.textContent).not.toContain('validate');
    // An SSE-driven refresh brings the repo's graph.
    rerender(
      <EngineGraph tasks={tasks} repos={[repo('acme/api', 0, graph)]} />,
    );
    expect(container.textContent).toContain('validate');
    expect(container.textContent).toContain('result branch');
    expect(container.querySelector('.ge-s-running')).not.toBeNull();
    const timer = () => container.querySelector('[data-start]')?.textContent;
    expect(timer()).toBe('0:02');
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(timer()).toBe('0:03');
  });
});

describe('resolveGraphClick', () => {
  const tasks = [task({ id: 7 })];
  const withSecurity = {
    ...repo('acme/api', 0, null),
    reviewers: [
      {
        id: 'code',
        nodeId: '@reviewer',
        name: 'Code review',
        block: 'block' as const,
      },
      {
        id: 'security',
        nodeId: '@security',
        name: 'Security',
        block: 'advice' as const,
      },
    ],
  };

  it('resolves a task, built-in and custom reviewers', () => {
    const repos = [repo('acme/api', 0, null)];
    expect(resolveGraphClick('7', tasks, repos)).toEqual({
      kind: 'task',
      taskId: 7,
    });
    expect(resolveGraphClick('r0:@reviewer', tasks, repos)).toEqual({
      kind: 'reviewer',
      repo: 'acme/api',
      reviewerId: 'code',
    });
    expect(resolveGraphClick('r0:@tester', tasks, repos)).toMatchObject({
      reviewerId: 'tester',
    });
    expect(
      resolveGraphClick('r0:@security', tasks, [withSecurity]),
    ).toMatchObject({
      reviewerId: 'security',
    });
  });

  it('ignores other engine nodes and unknown repos', () => {
    const repos = [withSecurity];
    expect(resolveGraphClick('r0:@validate', tasks, repos)).toBeNull();
    expect(resolveGraphClick('r0:@fixer', tasks, repos)).toBeNull();
    expect(resolveGraphClick('r5:@reviewer', tasks, repos)).toBeNull();
    expect(resolveGraphClick('nope', tasks, repos)).toBeNull();
  });

  it('picks the repo by position', () => {
    const repos = [repo('acme/api', 0, null), repo('acme/web', 1, null)];
    expect(resolveGraphClick('r1:@reviewer', tasks, repos)).toEqual({
      kind: 'reviewer',
      repo: 'acme/web',
      reviewerId: 'code',
    });
  });
});

describe('EngineGraph clicks', () => {
  it('dispatches tasks and reviewers (with sliceSeq) and ignores other nodes', () => {
    mounted.options.length = 0;
    const onSelectTask = vi.fn();
    const onSelectReviewer = vi.fn();
    render(
      <EngineGraph
        tasks={[task({ id: 4 })]}
        repos={[repo('acme/api', 0, null)]}
        sliceSeq={2}
        onSelectTask={onSelectTask}
        onSelectReviewer={onSelectReviewer}
      />,
    );
    const select = mounted.options.at(-1)!.onSelect!;
    act(() => select('4'));
    expect(onSelectTask).toHaveBeenCalledWith(4);
    act(() => select('r0:@tester'));
    expect(onSelectReviewer).toHaveBeenCalledWith({
      repo: 'acme/api',
      reviewerId: 'tester',
      sliceSeq: 2,
    });
    act(() => select('r0:@gate'));
    expect(onSelectTask).toHaveBeenCalledTimes(1);
    expect(onSelectReviewer).toHaveBeenCalledTimes(1);
  });

  it('draws selectedId as selected', () => {
    mounted.options.length = 0;
    const { container } = render(
      <EngineGraph tasks={[task({ id: 4 })]} selectedId="4" />,
    );
    expect(mounted.options.at(-1)!.selectedId).toBe('4');
    expect(
      container.querySelector('.ge-sel')?.getAttribute('data-node-id'),
    ).toBe('4');
  });
});
