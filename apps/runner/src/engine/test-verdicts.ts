import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestVerdict } from '@graph-execution-cloud/contracts';
import type { EngineCaseResult, EngineTestCase } from './types.js';

/**
 * The live tester's final verdicts (PRD §7.4). graph-execution writes each reviewer's report to
 * `<run-dir>/reports/round<N>/<reviewer>.json`; the tester's (`tester.json`) has
 * `cases: [{ id, verdict: 'pass' | 'fail' | 'blocked' | 'waived', evidence?, title? }]`, one per
 * plan case, every round. The last round's report holds the final verdicts.
 */

const TESTER_REPORT = 'tester.json';
/**
 * `waived` is set by the engine only (a case the arbiter or the user accepted as it is, with the
 * reason as its evidence); the engine itself reads a tester's own `waived` as `fail`.
 */
const VERDICTS: readonly string[] = ['pass', 'fail', 'blocked', 'waived'];
const NOTE_MAX = 500;

interface ReportCase {
  id?: unknown;
  verdict?: unknown;
  evidence?: unknown;
}

/** The last round's tester report in `runDir`, or null when the tester never reported. */
export function finalTesterReport(runDir: string): { round: number; cases: ReportCase[]; notes: string[] } | null {
  const reports = join(runDir, 'reports');
  if (!existsSync(reports)) return null;
  const rounds = readdirSync(reports)
    .map((name) => /^round(\d+)$/.exec(name))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => Number(m[1]))
    .filter((n) => existsSync(join(reports, `round${n}`, TESTER_REPORT)))
    .sort((a, b) => b - a);
  for (const round of rounds) {
    try {
      const json = JSON.parse(readFileSync(join(reports, `round${round}`, TESTER_REPORT), 'utf8')) as {
        cases?: unknown;
        notes?: unknown;
      };
      return {
        round,
        cases: Array.isArray(json.cases) ? (json.cases as ReportCase[]) : [],
        notes: Array.isArray(json.notes) ? json.notes.filter((n): n is string => typeof n === 'string') : [],
      };
    } catch {
      // A half-written report: the round before has the last complete verdicts.
    }
  }
  return null;
}

const shorten = (text: string) => {
  const t = text.trim().replace(/\s+/g, ' ');
  return t.length > NOTE_MAX ? `${t.slice(0, NOTE_MAX - 1)}…` : t;
};

/**
 * The final verdict of each of `cases` (the plan the engine run got) from its run folder. A case
 * without a verdict (no report, or the tester left it out) counts as `blocked`, as graph-execution
 * counts it.
 */
export function readFinalVerdicts(runDir: string, cases: EngineTestCase[]): EngineCaseResult[] {
  const report = finalTesterReport(runDir);
  const why = report?.notes[0] ? shorten(report.notes[0]) : 'The live tester didn’t check it';
  return cases.map((c) => {
    const found = report?.cases.find((r) => r.id === c.id);
    const verdict = typeof found?.verdict === 'string' && VERDICTS.includes(found.verdict) ? (found.verdict as TestVerdict) : null;
    const evidence = typeof found?.evidence === 'string' && found.evidence.trim() ? shorten(found.evidence) : undefined;
    const base = { id: c.id, title: c.title, repoDir: c.repoDir };
    if (!verdict) return { ...base, verdict: 'blocked' as const, note: why };
    return { ...base, verdict, ...(evidence ? { note: evidence } : {}) };
  });
}

/** The first case that failed, if any: every case must pass or be waived. */
export const firstFailure = (results: EngineCaseResult[]): EngineCaseResult | undefined =>
  results.find((r) => r.verdict === 'fail');

/** `Test case TP-2 failed: <title> (<evidence>)`. */
export function failureReason(c: Pick<EngineCaseResult, 'id' | 'title' | 'note'>): string {
  return `Test case ${c.id} failed: ${c.title}${c.note ? ` (${c.note})` : ''}`;
}
