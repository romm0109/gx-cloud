// The run's task graph, drawn by graph-execution's own renderer (`graph-execution/graph`). Pan and zoom
// work, and the graph is clickable for tasks and reviewers (`resolveGraphClick`); any other engine node
// (validate, fixer, apply…) ignores a click. Running timers tick every second in the renderer.
import {
  mountGraph,
  type GraphData,
  type GraphEdge,
  type GraphHandle,
  type GraphNode,
  type NodeStatus,
} from 'graph-execution/graph';
import 'graph-execution/graph.css';
import { useEffect, useRef, useState } from 'react';
import type { RepoRef, Task } from '../data/types';
import { isWaiting, taskLook } from '../data/status';

/** Our theme's tokens under the names graph.css reads (set on the host, as it asks). */
const THEME: Record<string, string> = {
  '--panel': 'var(--surface)',
  '--raised': 'var(--surface2)',
  '--text': 'var(--fg)',
  '--muted': 'var(--fg2)',
  '--border-strong': 'var(--border2)',
  '--bad': 'var(--err)',
  '--warn': 'var(--need)',
  '--glow': 'var(--shadow-pop)',
  '--diff-add-mark': 'var(--ok)',
  '--diff-del-mark': 'var(--err)',
};

/** `m:ss` or `h:mm:ss` in ms, for sample tasks that only have an elapsed text. */
function parseElapsed(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const parts = text.split(':').map(Number);
  if (parts.some(Number.isNaN)) return undefined;
  return parts.reduce((s, n) => s * 60 + n, 0) * 1000;
}

function statusOf(t: Task): NodeStatus {
  if (t.state === 'not_started') return isWaiting(t) ? 'waiting' : 'pending';
  return t.state;
}

function detailOf(t: Task): string | undefined {
  if (isWaiting(t)) return `waiting on #${t.waitingOn ?? t.deps[0]}`;
  if (t.state === 'escalated') return 'needs decision';
  if (t.state === 'validating') return 'checking';
  if (t.state === 'not_done') return 'not done';
  return undefined;
}

/**
 * The renderer's statuses (`NodeStatus`); an engine node with another status is drawn as `pending`.
 * `graph-execution/graph` exports no runtime list, so this is a `Record` over the type: a status
 * the renderer adds (or drops) in a new release fails typecheck here until it's listed.
 */
const NODE_STATUS_KEYS: Record<NodeStatus, true> = {
  pending: true,
  queued: true,
  waiting: true,
  running: true,
  validating: true,
  fixing: true,
  merging: true,
  integrating: true,
  merged: true,
  done: true,
  applied: true,
  failed: true,
  aborted: true,
  stopped: true,
  human: true,
  skipped: true,
  excluded: true,
  escalated: true,
  dropped: true,
  not_done: true,
};
const NODE_STATUSES = new Set<string>(Object.keys(NODE_STATUS_KEYS));

/**
 * One repo's engine nodes and edges, outside its tasks: node ids get `r<position>:`, and an edge
 * end that is one of the repo's tasks goes to our task node.
 */
function enginePart(
  repo: RepoRef,
  index: number,
  tasks: Task[],
  multi: boolean,
): GraphData {
  const graph = repo.engineGraph;
  if (!graph) return { nodes: [], edges: [] };
  const prefix = `r${repo.position ?? index}:`;
  const own = tasks.filter((t) =>
    t.repo === undefined ? !multi : t.repo === repo.name,
  );
  const taskNode = new Map(
    own
      .filter((t) => t.engineTaskId !== undefined)
      .map((t) => [t.engineTaskId!, String(t.id)]),
  );
  const short = repo.name.split('/').pop() ?? repo.name;
  const nodes: GraphNode[] = graph.nodes
    .filter((n) => !taskNode.has(n.id))
    .map((n) => {
      const known = NODE_STATUSES.has(n.status);
      return {
        ...(n as Partial<GraphNode>),
        id: prefix + n.id,
        title: multi ? `${n.title} · ${short}` : n.title,
        status: known ? (n.status as NodeStatus) : 'pending',
        ...(known ? {} : { detail: n.status }),
      };
    });
  const end = (id: string) => taskNode.get(id) ?? prefix + id;
  const edges = graph.edges.map((e) => ({
    ...e,
    from: end(e.from),
    to: end(e.to),
  }));
  return { nodes, edges };
}

/**
 * Our tasks, then each repo's engine pipeline (validate, reviewers, fixer, apply…), as
 * graph-execution's graph data. `mountedAt` anchors sample tasks' timers.
 */
export function toGraphData(
  tasks: Task[],
  repos: RepoRef[],
  mountedAt: number,
): GraphData {
  const nodes: GraphNode[] = tasks.map((t) => {
    let startedAt = t.startedAtMs;
    let endedAt = t.finishedAtMs;
    if (startedAt === undefined) {
      const ms = parseElapsed(t.elapsed);
      if (ms !== undefined) {
        startedAt = mountedAt - ms;
        // A sample task that isn't running keeps its elapsed text still.
        if (
          !['running', 'validating', 'merging', 'escalated'].includes(t.state)
        )
          endedAt = mountedAt;
      }
    }
    const detail = detailOf(t);
    return {
      id: String(t.id),
      title: t.title,
      status: statusOf(t),
      provider: t.provider,
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(detail ? { detail } : {}),
      ...(t.diff
        ? {
            changes: {
              added: t.diff.added,
              deleted: t.diff.deleted,
              files: Math.max(1, t.diff.files.length),
            },
          }
        : {}),
    };
  });
  const ids = new Set(tasks.map((t) => t.id));
  const edges: GraphEdge[] = tasks.flatMap((t) =>
    t.deps
      .filter((d) => ids.has(d))
      .map((d) => ({
        from: String(d),
        to: String(t.id),
        blocked: isWaiting(t),
      })),
  );
  const seen = new Set(edges.map((e) => `${e.from}>${e.to}`));
  const nodeIds = new Set(nodes.map((n) => n.id));
  repos.forEach((repo, i) => {
    const part = enginePart(repo, i, tasks, repos.length > 1);
    for (const n of part.nodes) {
      if (nodeIds.has(n.id)) continue;
      nodeIds.add(n.id);
      nodes.push(n);
    }
    // The engine also sends the edges between tasks, which we already have.
    for (const e of part.edges) {
      const key = `${e.from}>${e.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push(e);
    }
  });
  // An edge to a node that isn't drawn (say, an engine task we don't know) is left out.
  return {
    nodes,
    edges: edges.filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to)),
  };
}

const NO_REPOS: RepoRef[] = [];

const BUILTIN_REVIEWER_NODES = [
  { nodeId: '@reviewer', id: 'code' },
  { nodeId: '@tester', id: 'tester' },
];

export type GraphClick =
  | { kind: 'task'; taskId: number }
  | { kind: 'reviewer'; repo: string; reviewerId: string };

/** What a click on graph node `id` means: a task, a reviewer, or nothing (other engine nodes). */
export function resolveGraphClick(
  id: string,
  tasks: Task[],
  repos: RepoRef[],
): GraphClick | null {
  const task = tasks.find((t) => String(t.id) === id);
  if (task) return { kind: 'task', taskId: task.id };
  const m = /^r(\d+):(.+)$/.exec(id);
  if (!m) return null;
  const position = Number(m[1]);
  const nodeId = m[2]!;
  const repo = repos.find((r, i) => (r.position ?? i) === position);
  if (!repo) return null;
  const reviewers = repo.reviewers ?? BUILTIN_REVIEWER_NODES;
  const reviewer = reviewers.find((r) => r.nodeId === nodeId);
  return reviewer
    ? { kind: 'reviewer', repo: repo.name, reviewerId: reviewer.id }
    : null;
}

export function EngineGraph({
  tasks,
  repos = NO_REPOS,
  height = 300,
  onSelectTask,
  onSelectReviewer,
  selectedId,
  sliceSeq,
}: {
  tasks: Task[];
  repos?: RepoRef[];
  height?: number;
  onSelectTask?: (taskId: number | string) => void;
  onSelectReviewer?: (sel: {
    repo: string;
    reviewerId: string;
    sliceSeq?: number;
  }) => void;
  selectedId?: string;
  sliceSeq?: number;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<GraphHandle | null>(null);
  const [mountedAt] = useState(() => Date.now());
  // The renderer takes `selectedId` only at mount and moves its own selection on every click, with no
  // handle method to set it. Remounting would drop the user's pan and zoom, so the graph stays mounted
  // and the `ge-sel` mark is kept in line with `selectedId` on the DOM (see `syncSelection`).
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  // The select callback reads the latest props from here, since the mount effect runs once.
  const latest = useRef({
    tasks,
    repos,
    onSelectTask,
    onSelectReviewer,
    sliceSeq,
  });
  latest.current = { tasks, repos, onSelectTask, onSelectReviewer, sliceSeq };

  const syncSelection = () => {
    const host = hostRef.current;
    if (!host) return;
    for (const el of host.querySelectorAll('[data-node-id]'))
      el.classList.toggle(
        'ge-sel',
        el.getAttribute('data-node-id') === selectedRef.current,
      );
  };

  useEffect(() => {
    const graph = mountGraph(hostRef.current!, {
      interactive: true,
      keyboard: 'host',
      ariaLabel: 'Task graph',
      ...(selectedRef.current !== undefined
        ? { selectedId: selectedRef.current }
        : {}),
      onSelect: (id) => {
        const cur = latest.current;
        const hit = resolveGraphClick(id, cur.tasks, cur.repos);
        if (!hit) {
          // Ignored click: the renderer moved its selection; put ours back.
          syncSelection();
          return;
        }
        if (hit.kind === 'task') cur.onSelectTask?.(hit.taskId);
        else
          cur.onSelectReviewer?.({
            repo: hit.repo,
            reviewerId: hit.reviewerId,
            ...(cur.sliceSeq !== undefined ? { sliceSeq: cur.sliceSeq } : {}),
          });
      },
    });
    graphRef.current = graph;
    graph.update(
      toGraphData(latest.current.tasks, latest.current.repos, mountedAt),
    );
    syncSelection();
    return () => {
      graph.destroy();
      graphRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mountedAt]);

  useEffect(() => {
    graphRef.current?.update(toGraphData(tasks, repos, mountedAt));
    syncSelection();
  }, [tasks, repos, mountedAt, selectedId]);

  const done = tasks.filter((t) => t.state === 'merged').length;
  return (
    <>
      {/* Fills the card, which grows to the task panel's height beside it; `height` is the minimum. */}
      <div
        ref={hostRef}
        data-testid="engine-graph"
        style={
          {
            ...THEME,
            flex: '1 1 auto',
            minHeight: height,
            position: 'relative',
          } as React.CSSProperties
        }
      />
      {/* The graph is a picture: the same tasks as text, for screen readers. */}
      <ul
        className="sr-only"
        aria-label={`Task graph, ${tasks.length} tasks, ${done} done`}
      >
        {tasks.map((t) => (
          <li
            key={t.id}
          >{`Task ${t.id}, ${t.title}, ${isWaiting(t) ? `Waiting on task ${t.waitingOn ?? t.deps[0]}` : taskLook(t).label}`}</li>
        ))}
      </ul>
    </>
  );
}
