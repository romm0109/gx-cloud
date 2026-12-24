import type { RunnerContext } from './context.js';

/** A plain sentence for the run page's Activity feed. Never put commands, output or secrets in it. */
export function progress(
  ctx: Pick<RunnerContext, 'api'>,
  message: string,
): void {
  ctx.api.emit({ type: 'progress', message });
}

/** How each setup stage reads in the Activity feed. */
export const STAGE_TEXT = {
  install: 'Installing dependencies',
  build: 'Building',
  lint: 'Running lint and type checks',
  test: 'Running the tests',
} as const;
