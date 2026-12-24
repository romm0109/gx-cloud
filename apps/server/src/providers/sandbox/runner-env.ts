import type { SandboxSpec } from './types.js';

/** Where the sandbox image keeps the built runner, and the unprivileged user it runs as (architecture 4.9). */
export const RUNNER_COMMAND = 'node /opt/gx/runner/main.js';
export const RUNNER_USER = 'user';
export const SANDBOX_HOME = '/home/user';
export const SANDBOX_WORKDIR = `${SANDBOX_HOME}/work`;

/**
 * The runner's command under `timeout` (PRD R3, lock 2): after `maxLifetimeSeconds` the runner
 * gets SIGTERM (it saves a checkpoint and exits), and SIGKILL 60 s later if it is still there.
 */
export function lifetimeCommand(spec: Pick<SandboxSpec, 'maxLifetimeSeconds'>): string {
  return `timeout --signal=TERM --kill-after=60 ${spec.maxLifetimeSeconds} ${RUNNER_COMMAND}`;
}
