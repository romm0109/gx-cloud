import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Popover } from './ui';

function stubMedia(on: string[]) {
  const listeners = new Set<() => void>();
  const state = { on };
  vi.stubGlobal('matchMedia', (q: string) => ({
    get matches() {
      return state.on.includes(q);
    },
    media: q,
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  }));
  return (next: string[]) =>
    act(() => {
      state.on = next;
      listeners.forEach((l) => l());
    });
}
const PHONE = '(max-width: 599px)';
const RAIL = '(min-width: 600px) and (pointer: coarse)';

function Demo() {
  return (
    <div>
      <button type="button">outside</button>
      <Popover title="Notes" trigger={<button type="button">open</button>}>
        <p>body text</p>
      </Popover>
    </div>
  );
}

describe('Popover', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('opens on click, labels the dialog by its title, focuses it, and returns focus on Escape', async () => {
    const user = userEvent.setup();
    render(<Demo />);
    const trigger = screen.getByRole('button', { name: 'open' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await user.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Notes' });
    expect(dialog).toHaveAttribute('aria-labelledby');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(trigger).toHaveAttribute('aria-controls', dialog.id);
    expect(dialog).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  describe('layout modes', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      delete document.documentElement.dataset.controls;
    });

    it('is a sheet in phone mode', async () => {
      stubMedia([PHONE]);
      render(<Demo />);
      await userEvent.setup().click(screen.getByRole('button', { name: 'open' }));
      expect(screen.getByRole('dialog')).toHaveAttribute('data-sheet', 'true');
    });

    it.each([
      ['right', true],
      ['left', false],
    ] as const)('stays in the controls half in rail mode (%s)', async (side, right) => {
      vi.stubGlobal('innerWidth', 1000);
      document.documentElement.dataset.controls = side;
      stubMedia([RAIL]);
      render(<Demo />);
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: Element,
      ) {
        const anchor = this.classList.contains('popover-anchor');
        // The anchor sits on the wrong half, so the popover has to be moved over the fold.
        const x = anchor ? (right ? 100 : 800) : 0;
        const w = anchor ? 40 : 300;
        return { top: 100, bottom: 140, left: x, right: x + w, width: w, height: anchor ? 40 : 100, x, y: 100, toJSON() {} };
      });
      await userEvent.setup().click(screen.getByRole('button', { name: 'open' }));
      const left = parseFloat(screen.getByRole('dialog').style.left);
      if (right) expect(left).toBeGreaterThanOrEqual(500);
      else expect(left + 300).toBeLessThanOrEqual(500);
    });

    it('closes when the layout mode changes', async () => {
      const set = stubMedia([PHONE]);
      render(<Demo />);
      await userEvent.setup().click(screen.getByRole('button', { name: 'open' }));
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      set([RAIL]);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
  });

  it('opens from the keyboard', async () => {
    const user = userEvent.setup();
    render(<Demo />);
    await user.tab();
    await user.tab();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('dialog')).toHaveFocus();
  });

  it('closes on an outside click', async () => {
    const user = userEvent.setup();
    render(<Demo />);
    await user.click(screen.getByRole('button', { name: 'open' }));
    await user.click(screen.getByRole('button', { name: 'outside' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'outside' })).toHaveFocus();
  });

  describe('hover', () => {
    beforeEach(() => vi.useFakeTimers());

    const enter = (el: Element) => fireEvent.pointerEnter(el, { pointerType: 'mouse' });
    const leave = (el: Element) => fireEvent.pointerLeave(el, { pointerType: 'mouse' });

    it('opens after 100 ms without moving focus, and closes 200 ms after the mouse leaves', () => {
      render(<Demo />);
      const trigger = screen.getByRole('button', { name: 'open' });
      enter(trigger);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      act(() => void vi.advanceTimersByTime(100));
      const dialog = screen.getByRole('dialog');
      expect(dialog).not.toHaveFocus();
      leave(trigger);
      act(() => void vi.advanceTimersByTime(199));
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      act(() => void vi.advanceTimersByTime(1));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('stays open when the pointer moves into the popover', () => {
      render(<Demo />);
      const trigger = screen.getByRole('button', { name: 'open' });
      enter(trigger);
      act(() => void vi.advanceTimersByTime(100));
      leave(trigger);
      enter(screen.getByRole('dialog'));
      act(() => void vi.advanceTimersByTime(1000));
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      leave(screen.getByRole('dialog'));
      act(() => void vi.advanceTimersByTime(200));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('ignores touch pointers', () => {
      render(<Demo />);
      fireEvent.pointerEnter(screen.getByRole('button', { name: 'open' }), { pointerType: 'touch' });
      act(() => void vi.advanceTimersByTime(500));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
  });

  it('keeps 16 px from the right edge of a 375 px viewport', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('innerWidth', 375);
    vi.stubGlobal('innerHeight', 667);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const r = (left: number, top: number, width: number, height: number) =>
        ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect;
      if (this.getAttribute('role') === 'dialog') return r(0, 0, 343, 200);
      if (this.classList.contains('popover-anchor')) return r(300, 20, 70, 24);
      return r(0, 0, 0, 0);
    });
    render(<Demo />);
    await user.click(screen.getByRole('button', { name: 'open' }));
    const dialog = screen.getByRole('dialog');
    const left = parseFloat(dialog.style.left);
    expect(left).toBeGreaterThanOrEqual(16);
    expect(left + 343).toBeLessThanOrEqual(375 - 16);
    vi.unstubAllGlobals();
  });
});
