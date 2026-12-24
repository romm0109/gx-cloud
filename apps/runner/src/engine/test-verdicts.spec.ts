import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { firstFailure, readFinalVerdicts } from './test-verdicts.js';
import type { EngineTestCase } from './types.js';

describe('readFinalVerdicts', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const report = (round: number, cases: unknown[]) => {
    mkdirSync(join(dir, 'reports', `round${round}`), { recursive: true });
    writeFileSync(join(dir, 'reports', `round${round}`, 'tester.json'), JSON.stringify({ cases }));
  };
  const plan: EngineTestCase[] = [
    { id: 'T1', title: 'Paused card', steps: [], expected: '', repoDir: '/repo' },
    { id: 'T2', title: 'Create', steps: [], expected: '', repoDir: '/repo' },
  ];

  it('keeps a case the engine waived, with its reason, and it fails nothing', () => {
    dir = mkdtempSync(join(tmpdir(), 'verdicts-'));
    report(0, [
      { id: 'T1', verdict: 'fail', evidence: 'The Waiting card never shows' },
      { id: 'T2', verdict: 'pass' },
    ]);
    report(1, [
      { id: 'T1', verdict: 'waived', evidence: 'The Paused card is right' },
      { id: 'T2', verdict: 'pass' },
    ]);
    const results = readFinalVerdicts(dir, plan);
    expect(results).toEqual([
      { id: 'T1', title: 'Paused card', repoDir: '/repo', verdict: 'waived', note: 'The Paused card is right' },
      { id: 'T2', title: 'Create', repoDir: '/repo', verdict: 'pass' },
    ]);
    expect(firstFailure(results)).toBeUndefined();
  });

  it('counts an unknown verdict as blocked', () => {
    dir = mkdtempSync(join(tmpdir(), 'verdicts-'));
    report(0, [{ id: 'T1', verdict: 'skipped' }]);
    expect(readFinalVerdicts(dir, plan.slice(0, 1))[0]?.verdict).toBe('blocked');
  });
});
