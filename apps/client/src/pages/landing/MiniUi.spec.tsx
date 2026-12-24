import { render } from '@testing-library/react';
import type { ComponentType } from 'react';
import { describe, expect, it } from 'vitest';
import {
  MiniPackage,
} from './MiniUi';

const CASES: [string, ComponentType, string][] = [
  [
    'MiniPackage',
    MiniPackage,
    'Example package.json: graph-execution, MIT license',
  ],
];

describe.each(CASES)('%s', (_name, Component, label) => {
  it('renders one labelled image with the sc-card class', () => {
    const { container } = render(<Component />);
    const imgs = container.querySelectorAll('[role="img"]');
    expect(imgs).toHaveLength(1);
    const root = imgs[0]!;
    expect(root.getAttribute('aria-label')).toBe(label);
    expect(root.classList.contains('sc-card')).toBe(true);
    expect(root).toBe(container.firstElementChild);
    for (const child of Array.from(root.children)) {
      expect(child.getAttribute('aria-hidden')).toBe('true');
    }
  });

  it('has nothing interactive or focusable', () => {
    const { container } = render(<Component />);
    expect(
      container.querySelectorAll(
        'a, button, input, select, textarea, [tabindex]',
      ),
    ).toHaveLength(0);
  });
});

describe('fake data', () => {
  const text = (Component: ComponentType) =>
    render(<Component />).container.textContent ?? '';

  it('shows the example content', () => {
    expect(text(MiniPackage)).toContain('graph-execution');
  });
});
