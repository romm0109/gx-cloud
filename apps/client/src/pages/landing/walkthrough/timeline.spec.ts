import { describe, expect, it } from 'vitest';
import {
  CHAPTERS,
  END,
  HOLDS,
  OUT_AT,
  SPEEDS,
  beamState,
  camera,
  chapterAt,
  chapterEnd,
  chapterProgress,
  edgeState,
  nodeLabel,
  nodeState,
  poseAt,
  stageView,
} from './timeline';

describe('chapters', () => {
  it('maps time to a chapter', () => {
    expect(chapterAt(0)).toBe(0);
    expect(chapterAt(4499)).toBe(0);
    expect(chapterAt(4500)).toBe(1);
    expect(chapterAt(16000)).toBe(3);
    expect(chapterAt(26000)).toBe(5);
    expect(chapterAt(37000)).toBe(6);
  });

  it('ends each chapter one ms before the next starts', () => {
    expect(chapterEnd(0)).toBe(4499);
    expect(chapterEnd(5)).toBe(29999);
    expect(chapterEnd(6)).toBe(37499);
    expect(END).toBe(37500);
  });

  it('reports progress through a chapter', () => {
    expect(chapterProgress(2, 9000)).toBe(0);
    // In real time: the chapter at its speed, then its hold.
    const played = 5500 / SPEEDS[2];
    expect(chapterProgress(2, 9000 + 2750)).toBeCloseTo(played / 2 / (played + HOLDS[2]));
    expect(chapterProgress(2, chapterEnd(2), HOLDS[2] / 2)).toBeCloseTo((played + HOLDS[2] / 2) / (played + HOLDS[2]));
    expect(chapterProgress(6, chapterEnd(6))).toBeCloseTo(1);
    expect(chapterProgress(2, 20000)).toBe(1);
    expect(chapterProgress(2, 0)).toBe(0);
  });
});

describe('nodeState', () => {
  it('follows the run', () => {
    expect(nodeState('schema', 5000)).toBe('hid');
    expect(nodeState('schema', 6000)).toBe('idle');
    expect(nodeState('schema', 10000)).toBe('running');
    expect(nodeState('auth', 13500)).toBe('needs');
    expect(nodeState('api', 14000)).toBe('waiting');
    expect(nodeState('ui', 21500)).toBe('fixing');
    expect(nodeState('api', 27000)).toBe('fixing');
    expect(nodeState('api', 28000)).toBe('done');
    expect(nodeState('rsec', 26500)).toBe('found');
    expect(nodeState('rsec', 29000)).toBe('ok');
    expect(nodeState('rsty', 27000)).toBe('advice');
    expect(nodeState('pr', 31000)).toBe('done');
  });

  it('scrambles a task label only while it appears', () => {
    expect(nodeLabel('schema', 5600)).not.toBe('Schema');
    expect(nodeLabel('schema', 5600)).toHaveLength(6);
    expect(nodeLabel('schema', 6100)).toBe('Schema');
    expect(nodeLabel('review', 7600)).toBe('Review');
  });
});

describe('edges and beams', () => {
  it('draws, then flows once the source is done, with an orb while the target runs', () => {
    expect(edgeState('e1', 5000)).toEqual({ drawn: false, flowing: false, orb: false });
    expect(edgeState('e1', 6000)).toEqual({ drawn: true, flowing: false, orb: false });
    expect(edgeState('e1', 10000)).toEqual({ drawn: true, flowing: true, orb: true });
    expect(edgeState('e1', 12000)).toEqual({ drawn: true, flowing: true, orb: false });
  });

  it('keeps API → Review flowing while API fixes a review finding', () => {
    expect(edgeState('e8', 27000).flowing).toBe(true);
  });

  it('turns the security beam to API red while the finding is open', () => {
    expect(beamState('s1', 25000)).toBe('on');
    expect(beamState('s1', 26500)).toBe('red');
    expect(beamState('s1', 28000)).toBe('on');
    expect(beamState('y1', 27000)).toBe('off');
  });
});

describe('stageView', () => {
  it('opens the findings card during review', () => {
    const v = stageView(26500);
    expect(v.chapter).toBe(5);
    expect(v.findings).toEqual({ on: true, blocking: true, advice: false, fixed: false });
    expect(v.nodes.prd.dim).toBe(true);
    expect(v.nodes.api.dim).toBe(false);
  });

  it('fails then fixes UI lint during checks', () => {
    expect(stageView(21500).chips.ul).toEqual({ on: true, tone: 'bad', text: 'lint ✗' });
    expect(stageView(21500).chips.fixer.on).toBe(true);
    expect(stageView(22500).chips.ul).toEqual({ on: true, tone: 'ok', text: 'lint ✓' });
  });

  it('types the command and starts the run', () => {
    expect(stageView(0).typed).toBe('');
    expect(stageView(3000).typed).toBe('Build docs/prd/export.md with gx Cloud.');
    expect(stageView(3000).started).toBe(false);
    expect(stageView(3400).started).toBe(true);
  });
});

describe('camera', () => {
  const numbers = (s: string) => (s.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);

  it('is continuous across every chapter change and the final pull-back', () => {
    const cuts = [...CHAPTERS.slice(1), OUT_AT];
    for (const cut of cuts) {
      for (let t = cut - 200; t < cut + 3200; t += 10) {
        const a = poseAt(t);
        const b = poseAt(t + 10);
        // Scale moves less than 2% per 10 ms; nothing jumps.
        expect(Math.abs(b[2]! - a[2]!)).toBeLessThan(0.02);
        for (let i = 0; i < a.length; i++) expect(Math.abs(b[i]! - a[i]!)).toBeLessThan(3);
      }
    }
  });

  it('holds still within a chapter once the move is over', () => {
    expect(camera(12000)).toBe(camera(14000));
  });

  it('writes a 3D transform', () => {
    const c = camera(10000);
    expect(c).toMatch(/^translate3d\(.+\) scale\(.+\) rotateX\(.+deg\) rotateZ\(.+deg\)$/);
    expect(numbers(c)).toHaveLength(7);
  });

  it('hides the reviewers during the close-up on the pull request, and brings them back', () => {
    expect(stageView(31000).nodes.rsec.state).toBe('hid');
    expect(stageView(37000).nodes.rsec.state).toBe('ok');
  });
});
