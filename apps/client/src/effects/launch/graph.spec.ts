import { describe, expect, it } from 'vitest';
import { comeback } from './comeback';
import { dive } from './dive';
import { along, BANG, burnt, passes, ride } from './graph';

describe('the launch from "Get started"', () => {
  const { spots, trails, meet } = dive;

  it('starts at the button and ends with the pull request, the last to go off', () => {
    expect(spots[0]).toMatchObject({ when: BANG });
    expect(spots[0]!.title).toBeUndefined();
    expect(spots.at(-1)).toMatchObject({ title: 'Pull request', when: meet });
    for (const s of spots.slice(1, -1)) {
      expect(s.title).toBeTruthy();
      expect(s.when).toBeLessThan(meet);
    }
  });

  it('burns each trail from end to end, in time for the last blast', () => {
    for (const t of trails) {
      expect(t.arrives).toBeGreaterThan(t.leaves);
      expect(t.arrives).toBeLessThanOrEqual(meet);
      expect(burnt(t, t.leaves)).toBe(0);
      expect(burnt(t, t.arrives)).toBe(1);
      expect(along(t.curve, 1)).toEqual(t.curve[3]);
      expect(burnt(t, passes(t, 0.4))).toBeCloseTo(0.4);
    }
  });

  it.each([
    [1440, 900],
    [390, 844],
  ])(
    'has the pull request on a %i by %i screen when it goes off',
    (width, height) => {
      window.innerWidth = width;
      const { view } = dive.look(meet, width, height, [0.5, 0.5]);
      const [x, y, z] = spots.at(-1)!.at;
      const at = (k: number) =>
        view[k]! * x + view[k + 4]! * y + view[k + 8]! * z + view[k + 12]!;
      expect(at(3)).toBeGreaterThan(0);
      expect(Math.abs(at(0) / at(3))).toBeLessThan(0.8);
      expect(Math.abs(at(1) / at(3))).toBeLessThan(0.8);
    },
  );
});

it('splits one into three, nine and twenty-seven tasks', () => {
  expect(dive.spots).toHaveLength(1 + 3 + 9 + 27 + 1);
  expect(dive.trails.filter((t) => t.home)).toHaveLength(27);
});

it('goes straight from the button to the next page from "Log in"', () => {
  expect(comeback.meet).toBe(BANG);
  expect(comeback.meet + comeback.clear).toBeLessThan(dive.meet / 2);
  // The ring opens from the button itself.
  const { view } = comeback.look(BANG, 1440, 900, [0.75, 0.9]);
  expect(view[12]! / view[15]!).toBeCloseTo(0.75);
  expect(view[13]! / view[15]!).toBeCloseTo(0.9);
});

it('rides through its rows and stops at the last', () => {
  const path = [
    [0, 5],
    [1, 9],
    [2, 9],
  ];
  expect(ride(path, 1)[1]).toBe(9);
  expect(ride(path, 1.5)[1]).toBe(9);
  expect(ride(path, 50)[1]).toBe(9);
});
