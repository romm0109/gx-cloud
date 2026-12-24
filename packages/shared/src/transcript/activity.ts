import { buildSteps, type RawLine } from './parse.js';
import type { Step } from './types.js';

interface Node {
  kind: string;
  children?: Node[];
}

/** The last top-level action/helper; for a helper, its newest action/helper child, recursively. */
export function latestAction<T extends Node>(steps: readonly T[]): T | undefined {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    if (s.kind !== 'action' && s.kind !== 'helper') continue;
    return s.kind === 'helper' ? (inner(s) as T) : s;
  }
  return undefined;
}

function inner(helper: Node): Node {
  const kids = helper.children;
  if (kids) {
    for (let i = kids.length - 1; i >= 0; i--) {
      const k = kids[i]!;
      if (k.kind === 'action') return k;
      if (k.kind === 'helper') return inner(k);
    }
  }
  return helper;
}

const noTicks = (s: string): string => s.replace(/`/g, '');

function phrase(step: Step): string {
  if (step.status === 'running') {
    const subject = step.subject ?? '';
    if (step.kind === 'helper') return `Running a helper: ${subject}`;
    switch (step.tool) {
      case 'Bash':
        return `Running ${subject}`;
      case 'Edit':
      case 'MultiEdit':
      case 'NotebookEdit':
      case 'Write':
        return `Editing ${subject}`;
      case 'Read':
        return `Reading ${subject}`;
      case 'Grep':
      case 'Glob':
        return `Searching for ${subject}`;
    }
  }
  return noTicks(step.text);
}

const ACTIVE_SOURCE = /^(Coder|Fix round \d+|Merge)$/;

/** What the agent is doing right now, from its latest action. */
export class ActivityTracker {
  private lines: RawLine[] = [];
  private cache: string | null | undefined;

  push(line: { text: string; source?: string }): void {
    if (!ACTIVE_SOURCE.test(line.source || 'Coder')) return;
    this.lines.push(line);
    this.cache = undefined;
  }

  latest(): string | null {
    if (this.cache === undefined) {
      const step = latestAction(buildSteps(this.lines));
      this.cache = step ? phrase(step).slice(0, 200) : null;
    }
    return this.cache;
  }

  reset(): void {
    this.lines = [];
    this.cache = undefined;
  }
}
