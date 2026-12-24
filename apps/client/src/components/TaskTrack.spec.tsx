import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TaskTrack } from './ui';

const steps = (el: HTMLElement, cls = '') =>
  el.querySelectorAll(`.track > i${cls}`).length;

describe('TaskTrack', () => {
  it('fills one step per finished task and marks the next one', () => {
    const { container, rerender } = render(
      <TaskTrack done={3} total={7} state="active" />,
    );
    expect(steps(container)).toBe(7);
    expect(steps(container, '.is-done')).toBe(3);
    expect(steps(container, '.is-now')).toBe(1);
    rerender(<TaskTrack done={3} total={7} state="need" />);
    expect(steps(container, '.is-need')).toBe(1);
    rerender(<TaskTrack done={3} total={7} state="ended" />);
    expect(steps(container, '.is-now')).toBe(0);
  });

  it('shares 12 steps between more tasks, and fills the last only when all are done', () => {
    const { container, rerender } = render(
      <TaskTrack done={39} total={40} state="active" />,
    );
    expect(steps(container)).toBe(12);
    expect(steps(container, '.is-done')).toBe(11);
    rerender(<TaskTrack done={40} total={40} state="ended" />);
    expect(steps(container, '.is-done')).toBe(12);
  });

  it('draws nothing before the run has tasks', () => {
    const { container } = render(
      <TaskTrack done={0} total={0} state="active" />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
