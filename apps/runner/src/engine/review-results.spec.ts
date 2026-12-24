import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tempDir } from '../test/helpers.js';
import { readReviewResults } from './review-results.js';

let t: ReturnType<typeof tempDir>;
beforeEach(() => {
  t = tempDir();
});
afterEach(() => t.cleanup());

function report(round: number, id: string, body: unknown, raw = false) {
  const dir = join(t.dir, 'reports', `round${round}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), raw ? String(body) : JSON.stringify(body));
}

const finding = (id: string, status: string, extra = {}) => ({
  id,
  severity: 'major',
  description: `Problem ${id}`,
  status,
  ...extra,
});

describe('readReviewResults', () => {
  it('without a file reports code and tester, both blocking, not performed when missing', () => {
    expect(readReviewResults(t.dir, null)).toEqual([
      { id: 'code', name: 'Code review', block: 'block', status: 'not_performed', summary: null, findings: [] },
      { id: 'tester', name: 'Live test', block: 'block', status: 'not_performed', summary: null, findings: [] },
    ]);
  });

  it('reads the highest round, drops fixed findings and maps the fields', () => {
    report(1, 'code', { summary: 'old', findings: [finding('A', 'open')] });
    report(2, 'code', {
      summary: 'Looks mostly fine',
      findings: [
        finding('B', 'fixed'),
        finding('C', 'not_fixed', { file: 'a.ts', line: 3, failureScenario: 'x' }),
        finding('D', 'open', { severity: 'minor' }),
      ],
    });
    report(1, 'tester', { findings: [] });
    const [code, tester] = readReviewResults(t.dir, null);
    expect(code).toEqual({
      id: 'code',
      name: 'Code review',
      block: 'block',
      status: 'reviewed',
      summary: 'Looks mostly fine',
      findings: [
        { id: 'C', severity: 'major', file: 'a.ts', line: 3, description: 'Problem C' },
        { id: 'D', severity: 'minor', description: 'Problem D' },
      ],
    });
    expect(tester).toMatchObject({ status: 'reviewed', summary: null, findings: [] });
  });

  it('caps findings at 50', () => {
    report(1, 'code', { findings: Array.from({ length: 80 }, (_, i) => finding(`F${i}`, 'open')) });
    expect(readReviewResults(t.dir, null)[0]!.findings).toHaveLength(50);
  });

  it('a garbled report falls back to the round before, then to not_performed', () => {
    report(1, 'code', { summary: 'ok', findings: [] });
    report(2, 'code', '{ half', true);
    expect(readReviewResults(t.dir, null)[0]).toMatchObject({ status: 'reviewed', summary: 'ok' });
    report(1, 'code', '{ nope', true);
    expect(readReviewResults(t.dir, null)[0]).toMatchObject({ status: 'not_performed', findings: [] });
  });

  it('uses the reviewers of the file, with advice for blockAt never', () => {
    report(1, 'security', {
      notes: ['Security not needed: no changed file matches its files'],
      findings: [],
    });
    report(1, 'perf', { findings: [finding('P', 'open')] });
    const out = readReviewResults(t.dir, {
      reviewers: [
        { id: 'security', name: 'Security', blockAt: 'never' },
        { id: 'perf', name: 'Perf', blockAt: 'major' },
        { id: 'docs', name: 'Docs', blockAt: 'blocker' },
      ],
    });
    expect(out.map((r) => [r.id, r.block, r.status, r.findings.length])).toEqual([
      ['security', 'advice', 'not_needed', 0],
      ['perf', 'block', 'reviewed', 1],
      ['docs', 'block', 'not_performed', 0],
    ]);
  });

  it('accepts reviewer.json for the code reviewer', () => {
    report(1, 'reviewer', { summary: 'hi', findings: [] });
    expect(readReviewResults(t.dir, null)[0]).toMatchObject({ status: 'reviewed', summary: 'hi' });
  });
});
