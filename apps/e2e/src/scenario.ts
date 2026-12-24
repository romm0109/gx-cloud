/**
 * The fake engine's scenario, as the runner reads it from the PRD (`<!-- gx-fake: {...} -->`).
 * Typed after `apps/runner/src/agents/scenario.ts`; the runner checks it, and ignores an invalid
 * one with a warning in `runner.log`.
 */
export interface FakeScenarioInput {
  tasks?: number;
  chain?: boolean;
  taskSeconds?: number;
  escalate?: FakeEscalationInput | FakeEscalationInput[];
  escalateTask?: number;
  arbiterInvalid?: number;
  clarify?: boolean | Array<{ prompt: string; options: string[] }>;
  testCases?: boolean;
  testVerdicts?: Record<string, 'pass' | 'fail' | 'blocked'>;
  setup?: { missingSecret?: string; fail?: { command: string; output: string } };
  missingSecret?: string;
  baselineFailingTests?: string[];
  fixRound?: boolean;
  failTask?: number;
  failTaskAttempts?: number;
  crashSandbox?: { job: 'main' | 'slice' | 'demo'; sliceSeq?: number; times: number };
  slowTask?: { seq: number; ms: number };
  slowPhase?: { phase: 'setup' | 'planning' | 'slice_finish'; ms: number };
  badEvent?: boolean;
  failChecks?: number;
  addFiles?: Record<string, string>;
  parentChanged?: { task: number; parent: number };
  baseConflict?: 'unresolvable';
  demo?: FakeDemoInput & { slices?: Record<string, FakeDemoInput> };
  demoFails?: number;
  slices?: FakeSliceInput[];
  invalidSlicesFirst?: 'missing' | 'unknownParent' | 'cycle' | 'emptySlice' | 'siblingDependency';
}

export interface FakeEscalationInput {
  task: number;
  category: 'plan' | 'spec' | 'code';
  reason?: string;
  arbiter?: 'ask' | 'decide';
}

export interface FakeDemoInput {
  result?:
    | 'recorded'
    | 'app_not_started'
    | 'agent_failed'
    | 'timeout'
    | 'secret_in_video'
    | 'nothing_to_show';
  ui?: boolean | number;
  api?: boolean;
  cli?: boolean;
  mocked?: string[];
  problems?: string[];
  editAppFile?: boolean;
  demoFile?: 'write' | 'keep';
  seconds?: number;
}

export interface FakeSliceInput {
  seq: number;
  title?: string;
  summary?: string;
  parent?: number | null;
  tasks: number;
  repos?: Array<string | number>;
  testCases?: number;
  reason?: string;
  files?: string[][];
}

/** A PRD with every section the start check requires, scripted by `fake`. */
export function prd(title: string, fake: FakeScenarioInput = {}): string {
  return [
    `# ${title}`,
    '',
    `<!-- gx-fake: ${JSON.stringify(fake)} -->`,
    '',
    '## Problem',
    `${title} doesn't exist yet.`,
    '',
    '## Goals',
    `1. ${title} works.`,
    '',
    '## Non-goals',
    'None.',
    '',
    '## User stories',
    `As a user, I want ${title.toLowerCase()}, so that I can use it.`,
    '',
    '## Requirements',
    `${title} works as described.`,
    '',
    '## Success criteria',
    'It is observable.',
    '',
    '## Test plan',
    '1. Try it.',
    '',
  ].join('\n');
}
