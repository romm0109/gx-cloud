import { findMissingSections, REQUIRED_SECTIONS, SECTION_FIXES } from './headings.js';

const full = (overrides: Record<string, string | null> = {}) =>
  REQUIRED_SECTIONS.map((s) => {
    if (s in overrides) return overrides[s];
    return `## ${s}\n\nSome content for ${s}.\n`;
  })
    .filter((x) => x !== null)
    .join('\n');

describe('findMissingSections', () => {
  it('returns nothing for a complete PRD', () => {
    expect(findMissingSections(`# Title\n\n${full()}`)).toEqual([]);
  });

  it('reports every section of an empty PRD as missing, in order', () => {
    const missing = findMissingSections('# Just a title\n\nSome text.');
    expect(missing.map((m) => m.section)).toEqual([...REQUIRED_SECTIONS]);
    expect(missing.every((m) => m.problem === 'missing')).toBe(true);
  });

  it('reports a missing section with its fix', () => {
    expect(findMissingSections(full({ 'Test plan': null }))).toEqual([
      { section: 'Test plan', problem: 'missing', fix: 'Add a ## Test plan with end-to-end scenarios' },
    ]);
  });

  it('reports a section with only whitespace before the next heading as empty', () => {
    const prd = full({ Goals: '## Goals\n\n   \n\t\n' });
    expect(findMissingSections(prd)).toEqual([{ section: 'Goals', problem: 'empty', fix: SECTION_FIXES.Goals }]);
  });

  it('treats the last section with nothing after it as empty', () => {
    const prd = full({ 'Test plan': '## Test plan\n' });
    expect(findMissingSections(prd)).toEqual([
      expect.objectContaining({ section: 'Test plan', problem: 'empty' }),
    ]);
  });

  it('a section holding only ### headings is empty; ### headings with content count', () => {
    expect(findMissingSections(full({ 'Test plan': '## Test plan\n### T1\n### T2\n' }))).toEqual([
      expect.objectContaining({ section: 'Test plan', problem: 'empty' }),
    ]);
    expect(findMissingSections(full({ 'Test plan': '## Test plan\n### T1 — Export\n- **Steps:** …\n' }))).toEqual([]);
  });

  it('matches headings case-insensitively', () => {
    const prd = REQUIRED_SECTIONS.map((s) => `## ${s.toUpperCase()}\ncontent\n`).join('\n');
    expect(findMissingSections(prd)).toEqual([]);
    expect(findMissingSections(full({ 'User stories': '##   user STORIES  \n- As a dev…' }))).toEqual([]);
  });

  it('accepts the aliases', () => {
    const prd = full({
      'Success criteria': '## Acceptance Criteria\n- [ ] 200',
      'Test plan': '## e2e tests\n### T1\nsteps',
      'Non-goals': '## Out of scope\n- billing',
    });
    expect(findMissingSections(prd)).toEqual([]);
    expect(findMissingSections(full({ 'Test plan': '## Test scenarios\nT1' }))).toEqual([]);
  });

  it('reports an empty alias heading as empty', () => {
    expect(findMissingSections(full({ 'Non-goals': '## Out of scope\n' }))).toEqual([
      expect.objectContaining({ section: 'Non-goals', problem: 'empty' }),
    ]);
  });

  it('only counts level-2 headings', () => {
    const prd = full({ Problem: '### Problem\nIt is broken.' });
    expect(findMissingSections(prd)).toEqual([expect.objectContaining({ section: 'Problem', problem: 'missing' })]);
  });

  it('ignores headings inside fenced code blocks', () => {
    const prd = full({ Problem: null, Requirements: '## Requirements\n```md\n## Problem\n```\n' });
    expect(findMissingSections(prd)).toEqual([expect.objectContaining({ section: 'Problem', problem: 'missing' })]);
  });

  it('a non-empty duplicate wins over an empty one', () => {
    expect(findMissingSections(`${full()}\n## Goals\n`)).toEqual([]);
  });

  it('gives every section a fix', () => {
    for (const s of REQUIRED_SECTIONS) expect(SECTION_FIXES[s]).toMatch(new RegExp(`## ${s}`));
  });
});
