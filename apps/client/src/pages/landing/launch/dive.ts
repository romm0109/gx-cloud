// The launch from "Get started": the camera flies through the run while it happens. The button sets
// off three tasks, those nine, those twenty-seven, and all of them run on into one pull request.
import {
  BANG,
  dice,
  fly,
  jolt,
  polar,
  ride,
  type Film,
  type Spot,
  type Trail,
} from './graph';

const MEET = 3.2;
const END_Z = -135;

const TITLES = [
  'Schema|Auth|Emails',
  'Export API|Export button|Audit log|Rate limits|CSV writer|Email queue|Permissions|Webhooks|File storage',
  'Docs|Date filters|Progress bar|Retry failed|Download link|Empty state|Dark mode|Usage chart|Search',
  'Team roles|Invite flow|Error pages|Settings tab|Billing hook|Mobile menu|Shortcuts|Translations|Backups',
  'Health check|Log viewer|API limits|Onboarding|Share link|Preview|Templates|Release notes|Cleanup',
].flatMap((row) => row.split('|'));

/** Seconds, how far along it is, its drift right and up, its roll and its lens. */
const PATH = [
  [0, 9, 0, 0, 0, 58],
  [BANG, 9, 0, 0, 0, 58],
  [0.62, 3.5, 0.2, 0.1, 0.03, 74],
  [0.95, -4, 0.5, 0.4, 0.1, 78],
  [1.35, -13, 0.5, -0.8, 0.02, 80],
  [1.8, -22, -0.8, 0.3, -0.12, 78],
  [2.2, -34, -0.3, 0.6, -0.04, 82],
  [2.6, -60, 0.2, 0.2, 0.2, 94],
  [2.95, -95, 0, 0, 0.5, 100],
  [MEET, -122, 0, 0, 0.7, 100],
];

const roll = dice(11);
const spots: Spot[] = [{ at: [0, 0, 0], when: BANG, reach: 7, scale: 0 }];
const trails: Trail[] = [];

interface Wave {
  fan: number;
  radius: (i: number) => number;
  z: number;
  when: number;
  spread: number;
  reach: number;
  scale: number;
}
function split(from: Spot, angle: number, wave: Wave) {
  return [-1, 0, 1].map((i) => {
    const a = angle + i * wave.fan + (roll() - 0.5) * 0.16;
    const to: Spot = {
      at: polar(
        a,
        wave.radius(i) * (0.88 + roll() * 0.24),
        wave.z + (roll() - 0.5) * 6,
      ),
      when: wave.when + roll() * wave.spread,
      reach: wave.reach * (0.8 + roll() * 0.5),
      title: TITLES[spots.length - 1]!,
      scale: wave.scale,
    };
    spots.push(to);
    const [p, q] = [from.at, to.at];
    const dz = q[2] - p[2];
    trails.push({
      // Leaves outwards, arrives heading on.
      curve: [
        p,
        [
          p[0] + (q[0] - p[0]) * 0.55,
          p[1] + (q[1] - p[1]) * 0.55,
          p[2] + dz * 0.1,
        ],
        [q[0], q[1], q[2] - dz * 0.45],
        q,
      ],
      leaves: from.when + 0.02,
      arrives: to.when,
      home: false,
    });
    return { spot: to, angle: a };
  });
}
const three = split(spots[0]!, 1.75, {
  fan: 2.094,
  radius: () => 4.6,
  z: -14,
  when: 0.8,
  spread: 0.14,
  reach: 5.5,
  scale: 0.02,
});
const nine = three.flatMap((s) =>
  split(s.spot, s.angle, {
    fan: 0.7,
    radius: (i) => (i === 0 ? 14 : 9.5),
    z: -31,
    when: 1.16,
    spread: 0.28,
    reach: 6.5,
    scale: 0.024,
  }),
);
const rest = nine.flatMap((s) =>
  split(s.spot, s.angle, {
    fan: 0.24,
    radius: (i) => 15 + i * 7,
    z: -54,
    when: 1.62,
    spread: 0.42,
    reach: 7,
    scale: 0.03,
  }),
);
for (const { spot, angle } of rest) {
  const [x, y, z] = spot.at;
  trails.push({
    curve: [
      spot.at,
      [x * 1.15, y * 1.15, z - 22],
      polar(angle + 0.5, 3.2, END_Z + 34),
      [0, 0, END_Z],
    ],
    leaves: spot.when + 0.05,
    arrives: MEET - 0.02,
    home: true,
  });
}
spots.push({
  at: [0, 0, END_Z],
  when: MEET,
  reach: 12,
  title: 'Pull request',
  scale: 0.07,
});

export const dive: Film = {
  spots,
  trails,
  meet: MEET,
  clear: 0.85,
  lines: 0.55,
  look(t, width, height, at) {
    const [, z, dx, dy, lean, lens] = ride(PATH, t) as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const shake =
      0.1 *
        Math.min(
          2,
          jolt(spots, t, (s) => s.reach / (4 + Math.abs(s.at[2] - z))),
        ) +
      0.12 * Math.max(0, (t - 2.7) / 0.5) ** 2;
    return fly({ t, z, dx, dy, lean, lens, shake, at }, width, height);
  },
  card: (i, _t, look) => ({ at: spots[i]!.at, right: look.right, up: look.up }),
};
