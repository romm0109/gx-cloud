import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ReviewerResult } from '@graph-execution-cloud/contracts';

/**
 * Each reviewer's last report of an engine run (`<run-dir>/reports/round<N>/<id>.json`), as the
 * server stores it. The reviewers are the ones of the reviewers file the run started with, or the
 * built-in code reviewer and live tester without one.
 */

const MAX_FINDINGS = 50;
const SEVERITIES: readonly string[] = ['blocker', 'major', 'minor'];

interface ReviewerRef {
  id: string;
  name: string;
  block: 'advice' | 'block';
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const BUILTINS: ReviewerRef[] = [
  { id: 'code', name: 'Code review', block: 'block' },
  { id: 'tester', name: 'Live test', block: 'block' },
];

export function reviewersOfFile(file: unknown | null): ReviewerRef[] {
  if (!isRecord(file) || !Array.isArray(file.reviewers)) return BUILTINS;
  const out: ReviewerRef[] = [];
  for (const r of file.reviewers) {
    if (!isRecord(r) || typeof r.id !== 'string') continue;
    out.push({
      id: r.id,
      name: typeof r.name === 'string' && r.name ? r.name : r.id,
      block: r.blockAt === 'never' ? 'advice' : 'block',
    });
  }
  return out;
}

/** The round numbers in `reports`, newest first. */
function readRounds(reports: string): number[] {
  if (!existsSync(reports)) return [];
  return readdirSync(reports)
    .map((name) => /^round(\d+)$/.exec(name))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => Number(m[1]))
    .sort((a, b) => b - a);
}

const NOT_PERFORMED: Omit<ReviewerResult, 'id' | 'name' | 'block'> = {
  status: 'not_performed',
  summary: null,
  findings: [],
};

function parseReport(text: string): Record<string, unknown> | null {
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n\s*```/.exec(text);
  const json: unknown = JSON.parse(fenced ? fenced[1]! : text);
  if (Array.isArray(json)) return { findings: json };
  return isRecord(json) ? json : null;
}

function resultOf(ref: ReviewerRef, report: Record<string, unknown>): ReviewerResult {
  const notes = Array.isArray(report.notes) ? report.notes.filter((n): n is string => typeof n === 'string') : [];
  const rawStatus = typeof report.status === 'string' ? report.status : null;
  let status: ReviewerResult['status'] = 'reviewed';
  if (rawStatus === 'not_needed' || rawStatus === 'not_performed') status = rawStatus;
  else if (!rawStatus) {
    // The engine marks a skipped reviewer in its notes (`<name> not needed: …`, `… not performed`).
    if (notes.some((n) => /\bnot needed\b/i.test(n))) status = 'not_needed';
    else if (notes.some((n) => /\bnot performed\b/i.test(n))) status = 'not_performed';
  }
  const findings: ReviewerResult['findings'] = [];
  if (Array.isArray(report.findings)) {
    for (const [i, f] of report.findings.entries()) {
      if (!isRecord(f)) continue;
      const st = typeof f.status === 'string' ? f.status.toLowerCase() : 'open';
      if (st !== 'open' && st !== 'not_fixed') continue;
      if (typeof f.description !== 'string' || !f.description) continue;
      const sev = typeof f.severity === 'string' ? f.severity.toLowerCase() : '';
      findings.push({
        id: typeof f.id === 'string' && f.id ? f.id : `F${i + 1}`,
        severity: (SEVERITIES.includes(sev) ? sev : 'minor') as 'blocker' | 'major' | 'minor',
        ...(typeof f.file === 'string' && f.file ? { file: f.file } : {}),
        ...(typeof f.line === 'number' && Number.isInteger(f.line) ? { line: f.line } : {}),
        description: f.description,
      });
      if (findings.length >= MAX_FINDINGS) break;
    }
  }
  const summary = typeof report.summary === 'string' && report.summary.trim() ? report.summary : null;
  return { id: ref.id, name: ref.name, block: ref.block, status, summary, findings };
}

/**
 * The last report of each reviewer in `runDir`: the highest round that has one. A missing or
 * unreadable report is `not_performed`. Never throws.
 */
export function readReviewResults(runDir: string, reviewersFile: unknown | null): ReviewerResult[] {
  const reports = join(runDir, 'reports');
  let roundNumbers: number[] = [];
  try {
    roundNumbers = readRounds(reports);
  } catch {
    roundNumbers = [];
  }
  return reviewersOfFile(reviewersFile).map((ref) => {
    const names = ref.id === 'code' ? ['code.json', 'reviewer.json'] : [`${ref.id}.json`];
    for (const round of roundNumbers) {
      for (const name of names) {
        const path = join(reports, `round${round}`, name);
        if (!existsSync(path)) continue;
        try {
          const report = parseReport(readFileSync(path, 'utf8'));
          if (report) return resultOf(ref, report);
        } catch {
          // Half-written: the round before has the last complete report.
        }
      }
    }
    return { id: ref.id, name: ref.name, block: ref.block, ...NOT_PERFORMED };
  });
}
