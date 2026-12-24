import { describe, expect, it } from 'vitest';
import {
  arrivals,
  build,
  between,
  CARDS,
  DEPTH,
  hang,
  NOTES,
  pose,
  PR,
  PRD,
  scenePosition,
  SCENES,
  statusAt,
  STUCK,
} from './cards';

describe.each([
  ['a wide screen', 1.6],
  ['a phone', 0.46],
])('the run on %s', (_name, aspect) => {
  const run = hang(aspect);

  it('goes from the PRD to every card, the pull request too', () => {
    const when = arrivals(run, PRD);
    expect(when[PRD]).toBe(0);
    for (const i of run.cards) {
      expect(when[i]).toBeLessThan(Infinity);
      expect(run.at[i]!.every(Number.isFinite)).toBe(true);
    }
    expect(when[PR]).toBeGreaterThan(0);
  });

  it('only joins cards that are there, at both ends of the line', () => {
    expect(run.links.length).toBeGreaterThan(0);
    for (const { from, to, curve } of run.links) {
      expect(curve[0]).toEqual(run.at[from]);
      expect(curve[3]).toEqual(run.at[to]);
    }
  });
});

it('shows every card on a wide screen, and fewer on a phone', () => {
  expect(hang(1.6).cards).toHaveLength(CARDS.length);
  expect(hang(0.46).cards.length).toBeLessThan(CARDS.length);
});

it('runs both ways from any card', () => {
  const run = hang(1.6);
  for (const i of run.cards)
    expect(Math.max(...arrivals(run, i))).toBeLessThan(Infinity);
});

it('takes a card from waiting to merged and back', () => {
  expect([-1, 0, 0.8, 1, 3, 9].map(statusAt)).toEqual([
    'waiting',
    'writing',
    'writing',
    'merged',
    'merged',
    'waiting',
  ]);
});

describe('scenePosition', () => {
  const middles = [400, 1200, 2000];
  it('is a whole number at each scene and stays in range', () => {
    expect(scenePosition(middles, 0)).toBe(0);
    expect(scenePosition(middles, 400)).toBe(0);
    expect(scenePosition(middles, 1200)).toBe(1);
    expect(scenePosition(middles, 9999)).toBe(2);
    expect(scenePosition([], 10)).toBe(0);
  });

  it('holds around a scene and moves in between', () => {
    expect(scenePosition(middles, 480)).toBe(0);
    expect(scenePosition(middles, 800)).toBeCloseTo(0.5);
    expect(scenePosition(middles, 1130)).toBe(1);
  });
});

describe.each([1.6, 0.46])(
  'the cards on a screen %s wide for each high',
  (aspect) => {
    const run = hang(aspect);

    it('has every card it shows in every scene, and no other', () => {
      for (const scene of SCENES)
        CARDS.forEach((_, i) => {
          const p = pose(scene, i, aspect, run, null);
          expect(p === null).toBe(!run.cards.includes(i));
          if (p)
            expect(
              [...p.at, p.scale, p.tumble, p.light].every(Number.isFinite),
            ).toBe(true);
        });
    });

    it('hangs them where they are in the hero, and makes the pull request the largest at the end', () => {
      for (const i of run.cards)
        expect(pose('hero', i, aspect, run, null)!.at).toEqual(run.at[i]);
      const end = run.cards.map(
        (i) => pose('end', i, aspect, run, null)!.scale,
      );
      expect(Math.max(...end)).toBe(pose('end', PR, aspect, run, null)!.scale);
    });

    it('lines the engine up one column per step, around the package.json card', () => {
      const box = { x: 0.4, y: 0, w: 0.2, h: 0.2 };
      const at = (i: number) => pose('oss', i, aspect, run, box)!.at;
      for (const i of run.cards)
        for (const j of run.cards)
          if (DEPTH[i]! < DEPTH[j]!) expect(at(i)[0]).toBeLessThan(at(j)[0]);
    });
  },
);

it('moves smoothly from one pose to the next', () => {
  const run = hang(1.6);
  const [a, b] = [
    pose('hero', 3, 1.6, run, null)!,
    pose('problem', 3, 1.6, run, null)!,
  ];
  expect(between(a, b, 0)).toEqual(a);
  expect(between(a, b, 1)).toEqual(b);
  expect(between(a, b, 0.5).at[0]).toBeCloseTo((a.at[0] + b.at[0]) / 2);
});

it('says what goes wrong in words the app has', () => {
  for (const s of STUCK) expect(NOTES).toContain(s);
  expect(DEPTH[PRD]).toBe(0);
  expect(Math.max(...DEPTH)).toBe(DEPTH[PR]);
});

describe('build', () => {
  const run = hang(16 / 9);
  const { starts, done } = build(run, 1);

  it('writes a card only once the light from every card it waits for has reached it', () => {
    for (const { from, to, long } of run.links)
      expect(starts[to]).toBeGreaterThanOrEqual(done[from]! + long / 8);
    for (const i of run.cards) expect(done[i]).toBeGreaterThan(starts[i]!);
  });

  it('starts at the PRD and ends at the pull request', () => {
    expect(starts[PRD]).toBe(0);
    expect(done[PR]).toBe(Math.max(...run.cards.map((i) => done[i]!)));
  });
});
