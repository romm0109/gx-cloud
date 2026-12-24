import type { TranscriptStep } from '@graph-execution-cloud/contracts';

/** Internal builder state: a public step plus what the activity phrase needs. */
export interface Step extends Omit<TranscriptStep, 'children'> {
  children?: Step[];
  /** tool name (Bash, Edit, …) */
  tool?: string;
  /** the command, path, pattern or description the action is about */
  subject?: string;
}

export interface ParseContext {
  source: string;
  /** Adds a step: top-level (gets the next `seq`) or to `parent.children` (numbered from 0). */
  push(step: Omit<Step, 'seq' | 'source'>, parent?: Step): Step;
  /** Adds text to the open message of this source, or starts one. */
  message(text: string, parent?: Step): void;
  /** Steps that a later line updates in place (tool use id → step). */
  byKey: Map<string, Step>;
  /** tool use id → helper step (children go under it). */
  helpers: Map<string, Step>;
  shortPath(p: string): string;
}

/** Returns true when it recognised the line. */
export type LineHandler = (obj: Record<string, unknown>, ctx: ParseContext) => boolean;
