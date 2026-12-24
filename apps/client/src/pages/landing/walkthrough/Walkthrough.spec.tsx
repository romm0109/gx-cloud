import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SPEEDS } from './timeline';
import { Walkthrough } from './Walkthrough';

const FAKE: Parameters<typeof vi.useFakeTimers>[0] = {
  toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance'],
};

/** A fake IntersectionObserver; the returned function reports how much of the stage is on screen. */
function fakeObserver() {
  const callbacks: IntersectionObserverCallback[] = [];
  class FakeObserver {
    constructor(cb: IntersectionObserverCallback) {
      callbacks.push(cb);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  vi.stubGlobal('IntersectionObserver', FakeObserver);
  return (intersectionRatio: number) =>
    act(() => {
      const entry = { intersectionRatio, isIntersecting: intersectionRatio > 0 } as IntersectionObserverEntry;
      for (const cb of callbacks) cb([entry], {} as IntersectionObserver);
    });
}

/** Plays `ms` of the Review chapter's timeline. */
const playTimeline = (ms: number) => play(ms / SPEEDS[5]);
const play = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });
const node = (c: HTMLElement, id: string) => c.querySelector(`[data-node="${id}"]`);
const current = () => screen.getByRole('button', { current: 'step' });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  vi.useFakeTimers(FAKE);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Walkthrough', () => {
  it('plays from one chapter into the next without scrolling, after holding on the last frame', () => {
    const { container } = render(<Walkthrough phone={false} />);
    // Chapter 1 plays for 1.9 s and then holds for 1.4 s.
    play(3000);
    expect(current()).toHaveTextContent('PRD');
    expect(container.querySelector('.wt-term-body')).toHaveTextContent('Build docs/prd/export.md with gx Cloud.');
    expect(node(container, 'prd')).toHaveAttribute('data-state', 'hid');
    play(800);
    expect(current()).toHaveTextContent('Graph');
    expect(node(container, 'prd')).not.toHaveAttribute('data-state', 'hid');
  });

  it('plays a chapter from its start when its rail button is clicked', () => {
    const { container } = render(<Walkthrough phone={false} />);
    press('Review');
    expect(current()).toHaveTextContent('Review');
    playTimeline(3100);
    const findings = screen.getByTestId('wt-findings');
    expect(findings).not.toHaveClass('is-off');
    expect(findings.querySelector('.wt-row--block')).toHaveClass('is-on');
    expect(findings).toHaveTextContent('SECURITY · BLOCKING');
    expect(node(container, 'api')).toHaveAttribute('data-state', 'fixing');
  });

  it('goes forward and back one chapter at a time', () => {
    const { container } = render(<Walkthrough phone={false} />);
    expect(screen.getByRole('button', { name: 'Previous step' })).toBeDisabled();
    press('Next step');
    press('Next step');
    expect(current()).toHaveTextContent('Sandbox');
    play(3000);
    press('Previous step');
    expect(current()).toHaveTextContent('Graph');
    expect(node(container, 'schema')).toHaveAttribute('data-state', 'hid');
    press('PR');
    expect(screen.getByRole('button', { name: 'Next step' })).toBeDisabled();
  });

  it('moves with the left and right arrow keys, but not with a modifier', () => {
    render(<Walkthrough phone={false} />);
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(current()).toHaveTextContent('PRD');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(current()).toHaveTextContent('Graph');
    fireEvent.keyDown(window, { key: 'ArrowRight', altKey: true });
    expect(current()).toHaveTextContent('Graph');
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(current()).toHaveTextContent('PRD');
  });

  it('pauses and resumes, and plays on when a chapter is picked while paused', () => {
    const { container } = render(<Walkthrough phone={false} />);
    press('Review');
    playTimeline(1000);
    press('Pause');
    play(20_000);
    expect(node(container, 'rsec')).toHaveAttribute('data-state', 'scan');
    press('Play');
    playTimeline(2000);
    expect(node(container, 'rsec')).toHaveAttribute('data-state', 'found');
    press('Pause');
    press('Next step');
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
  });

  it('stops at the end and offers to play again', () => {
    const { container } = render(<Walkthrough phone={false} />);
    press('PR');
    play(20_000);
    expect(current()).toHaveTextContent('PR');
    expect(node(container, 'pr')).toHaveAttribute('data-state', 'done');
    press('Play again');
    expect(current()).toHaveTextContent('PRD');
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
  });

  it('waits until half of the stage is on screen, and stops when it leaves', () => {
    const report = fakeObserver();
    render(<Walkthrough phone={false} />);
    play(15_000);
    report(0.2);
    play(15_000);
    expect(current()).toHaveTextContent('PRD');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(current()).toHaveTextContent('PRD');
    report(0.8);
    play(5200);
    expect(current()).toHaveTextContent('Graph');
    report(0.1);
    play(15_000);
    expect(current()).toHaveTextContent('Graph');
  });

  it('shows one card at a time and keeps all seven in the accessibility tree', () => {
    render(<Walkthrough phone={false} />);
    play(100);
    press('Decision');
    play(2000);
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(7);
    const cards = document.querySelectorAll<HTMLElement>('.wt-slot .wt-card');
    expect(Number(cards[3]!.style.opacity)).toBeGreaterThan(0.9);
    expect(Number(cards[0]!.style.opacity)).toBeLessThan(0.1);
    expect(cards[0]!.style.pointerEvents).toBe('none');
  });

  it('numbers the rail on a phone', () => {
    const { container } = render(<Walkthrough phone />);
    const rail = [...container.querySelectorAll('.wt-rail button')];
    expect(rail.map((b) => b.textContent)).toEqual(['01', '02', '03', '04', '05', '06', '07']);
  });

  it('keeps the stage out of the accessibility tree', () => {
    const { container } = render(<Walkthrough phone={false} />);
    expect(container.querySelector('.wt-stage')).toHaveAttribute('aria-hidden', 'true');
  });
});
