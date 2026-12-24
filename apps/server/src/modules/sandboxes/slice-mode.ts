/**
 * Whether the run's slices are built in their own sandboxes (R4). Every run does except a Codex
 * subscription run, whose login can't be relayed: it builds them in the main sandbox. A Claude
 * subscription run's slice sandboxes reach Claude through the main sandbox's login relay (R6).
 */
export const buildsInSliceSandboxes = (run: {
  provider: string;
  accessMode: string;
}): boolean => !buildsInMainSandbox(run);

/**
 * A Codex subscription run: its main sandbox builds every slice and records every demo, one step
 * at a time, as the server sends them (`build_slice`, `record_demo`; `main-slices.ts`).
 */
export const buildsInMainSandbox = (run: { provider: string; accessMode: string }): boolean =>
  run.provider === 'codex' && run.accessMode === 'subscription';

/** A Claude subscription run: its slice and demo sandboxes reach Claude through the login relay (R6). */
export const usesLoginRelay = (run: {
  provider: string;
  accessMode: string;
}): boolean => run.provider === 'claude' && run.accessMode === 'subscription';

/** The sandbox that holds the run's login and opens its relay tunnel: the main one of a relay run. */
export const isRelayHost = (
  run: { provider: string; accessMode: string },
  sandbox: { job: string },
): boolean => usesLoginRelay(run) && sandbox.job === 'main';
