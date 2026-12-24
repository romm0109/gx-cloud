/**
 * Adds the sections the heading precheck requires (`modules/prd/headings.ts`) to a test PRD, so
 * a short one starts a run. The fake planner plans from the other `##` sections only.
 */
export function withRequiredSections(prd: string): string {
  return [
    prd.trimEnd(),
    '',
    '## Problem',
    'A problem.',
    '## Goals',
    '1. A goal.',
    '## Non-goals',
    'None.',
    '## User stories',
    'As a user, I want it, so that I can use it.',
    '## Requirements',
    'It works.',
    '## Success criteria',
    'It is observable.',
    '## Test plan',
    '1. Try it.',
    '',
  ].join('\n');
}
