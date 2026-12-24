import { describe, expect, it } from 'vitest';
import { sliceSpec } from './slice-spec.js';

const prd = `# Feature

## Problem

Users can't do X.

## Goals

- Goal A
- Goal B

## Non-goals

- Not Y

## Test plan

### T1 — a
`;

describe('sliceSpec (R8)', () => {
  it('is the excerpt plus the Problem and Non-goals', () => {
    const spec = sliceSpec(prd, 'Goal A only');
    expect(spec).toContain("Users can't do X.");
    expect(spec).toContain('Not Y');
    expect(spec).toContain('Goal A only');
    expect(spec).not.toContain('Goal B');
    expect(spec).not.toContain('T1');
  });
  it('is the whole PRD without an excerpt', () => {
    expect(sliceSpec(prd, undefined)).toBe(prd);
    expect(sliceSpec(prd, '  ')).toBe(prd);
  });
  it('copes with a PRD without those sections', () => {
    expect(sliceSpec('# P\n', 'part')).toBe('## This slice\n\npart\n');
  });
});
