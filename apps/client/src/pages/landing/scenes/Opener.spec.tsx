import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../../../test/render';
import { Opener, REPEAT_PACE } from './Opener';

const open = () =>
  renderWithProviders(<Opener ctaTo="/signup" ctaLabel="Get started" onHow={() => undefined} />).container.querySelector(
    '.ls-op',
  )!;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

describe('Opener', () => {
  it('plays the boring session, glitches, then shows the hero', () => {
    const op = open();
    expect(op).toHaveAttribute('data-phase', 'boring');
    expect(document.body.style.overflow).toBe('hidden');
    expect(op).toHaveTextContent('Working… (3h 12m 08s');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(op).toHaveTextContent('Working… (3h 12m 10s');
    act(() => {
      vi.advanceTimersByTime(3700);
    });
    expect(op).toHaveAttribute('data-phase', 'glitch');
    expect(op).not.toHaveAttribute('data-room');
    act(() => {
      vi.advanceTimersByTime(1250);
    });
    expect(op).toHaveAttribute('data-room');
    expect(op).toHaveAttribute('data-phase', 'glitch');
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(op).toHaveAttribute('data-phase', 'hero');
    expect(document.body.style.overflow).toBe('');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('has no skip button', () => {
    open();
    expect(screen.queryByRole('button', { name: /skip/i })).toBeNull();
  });

  it('plays much faster once it has been seen', () => {
    const first = open();
    act(() => {
      vi.advanceTimersByTime(5600);
    });
    act(() => {
      vi.advanceTimersByTime(1900);
    });
    expect(first).toHaveAttribute('data-phase', 'hero');
    expect(localStorage.getItem('gx-intro-seen')).toBe('1');
    cleanup();

    const again = open();
    expect(again).toHaveAttribute('data-phase', 'boring');
    act(() => {
      vi.advanceTimersByTime(5600 / REPEAT_PACE);
    });
    expect(again).toHaveAttribute('data-phase', 'glitch');
    act(() => {
      vi.advanceTimersByTime((7500 - 5600) / REPEAT_PACE);
    });
    expect(again).toHaveAttribute('data-phase', 'hero');
    expect(again).toHaveAttribute('data-room');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('skips straight to the hero on a click anywhere', () => {
    const op = open();
    fireEvent.click(op.querySelector('.ls-mess')!);
    expect(op).toHaveAttribute('data-phase', 'hero');
    expect(localStorage.getItem('gx-intro-seen')).toBe('1');
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(op).toHaveAttribute('data-phase', 'hero');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('skips on Escape', () => {
    const op = open();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(op).toHaveAttribute('data-phase', 'hero');
  });

  it('takes the intro away and reports once when the hero shows', () => {
    const onHero = vi.fn();
    const { container } = renderWithProviders(
      <Opener ctaTo="/signup" ctaLabel="Get started" onHow={() => undefined} onHero={onHero} />,
    );
    expect(container.querySelector('.ls-mess')).not.toBeNull();
    expect(onHero).not.toHaveBeenCalled();
    fireEvent.click(container.querySelector('.ls-op')!);
    expect(container.querySelector('.ls-mess')).toBeNull();
    expect(onHero).toHaveBeenCalledTimes(1);
  });

  it('keeps the hero heading and its call to action in the page from the start', () => {
    open();
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Hand off the spec. Come back to a PR.');
    expect(screen.getByRole('link', { name: 'Get started' })).toHaveAttribute('href', '/signup');
  });
});
