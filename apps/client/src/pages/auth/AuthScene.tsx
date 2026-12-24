// Beside the sign-in forms: a still of a run's task graph, shot at an angle and lit like a film frame.
// Only a picture, so it is hidden from screen readers, and CSS leaves it out on narrow screens.
import './AuthScene.css';

type State = 'done' | 'now' | 'next';
interface Node {
  x: number;
  y: number;
  title: string;
  note: string;
  state: State;
}

const W = 232;
const H = 76;

const NODES: Node[] = [
  { x: 0, y: 212, title: 'PRD', note: 'export.md', state: 'done' },
  { x: 330, y: 60, title: 'Schema', note: 'merged', state: 'done' },
  { x: 330, y: 212, title: 'Auth', note: 'merged', state: 'done' },
  { x: 330, y: 364, title: 'Emails', note: 'merged', state: 'done' },
  { x: 660, y: 136, title: 'Export API', note: 'writing', state: 'now' },
  { x: 660, y: 288, title: 'Export button', note: 'checking', state: 'now' },
  { x: 990, y: 60, title: 'Audit log', note: 'waiting', state: 'next' },
  { x: 990, y: 288, title: 'Docs', note: 'waiting', state: 'next' },
  { x: 1320, y: 174, title: 'Pull request', note: 'waiting', state: 'next' },
];

/** From node, to node. */
const EDGES: [number, number][] = [
  [0, 1],
  [0, 2],
  [0, 3],
  [1, 4],
  [2, 4],
  [2, 5],
  [3, 5],
  [4, 6],
  [4, 7],
  [5, 7],
  [6, 8],
  [7, 8],
];

function Graph() {
  return (
    <svg viewBox="-20 20 1592 460" width={1592} height={460}>
      {EDGES.map(([from, to]) => {
        const a = NODES[from]!;
        const b = NODES[to]!;
        const x1 = a.x + W;
        const y1 = a.y + H / 2;
        const y2 = b.y + H / 2;
        const mid = (x1 + b.x) / 2;
        return (
          <path
            key={`${from}-${to}`}
            className="as-edge"
            data-state={b.state}
            d={`M${x1} ${y1}C${mid} ${y1} ${mid} ${y2} ${b.x} ${y2}`}
          />
        );
      })}
      {NODES.map((n) => (
        <g
          key={n.title}
          className="as-node"
          data-state={n.state}
          transform={`translate(${n.x} ${n.y})`}
        >
          <rect width={W} height={H} rx={12} />
          <circle cx={24} cy={30} r={5} />
          <text className="as-title" x={42} y={35}>
            {n.title}
          </text>
          <text className="as-note" x={42} y={57}>
            {n.note}
          </text>
        </g>
      ))}
    </svg>
  );
}

export function AuthScene() {
  return (
    <div className="auth-scene" aria-hidden="true">
      <div className="as-shot">
        {/* Two prints of the same graph, sharp in the middle and soft at the edges: a shallow focus. */}
        <div className="as-plane as-soft">
          <Graph />
        </div>
        <div className="as-plane as-sharp">
          <Graph />
        </div>
      </div>
    </div>
  );
}
