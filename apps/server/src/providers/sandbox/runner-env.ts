import type { SandboxSpec } from './types.js';

/** Where the sandbox image keeps the built runner, and the unprivileged user it runs as (architecture 4.9). */
export const RUNNER_COMMAND = 'node /opt/gx/runner/main.js';
export const RUNNER_USER = 'user';
/** Where a sandbox pod has the organization's CA certificates (`OPENSHIFT_SANDBOX_CA_CONFIGMAP`). */
export const CA_DIR = '/etc/gx-ca';
const CA_FILE = `${CA_DIR}/ca-bundle.crt`;
/** What makes Node, git, curl, Python, Ruby, Go and Cargo trust them. Java has its own store. */
export const CA_ENV = {
  NODE_EXTRA_CA_CERTS: CA_FILE,
  SSL_CERT_FILE: CA_FILE,
  GIT_SSL_CAINFO: CA_FILE,
  CURL_CA_BUNDLE: CA_FILE,
  REQUESTS_CA_BUNDLE: CA_FILE,
  PIP_CERT: CA_FILE,
  CARGO_HTTP_CAINFO: CA_FILE,
} as const;

export const SANDBOX_HOME = '/home/user';
export const SANDBOX_WORKDIR = `${SANDBOX_HOME}/work`;

/**
 * The runner's command under `timeout` (PRD R3, lock 2): after `maxLifetimeSeconds` the runner
 * gets SIGTERM (it saves a checkpoint and exits), and SIGKILL 60 s later if it is still there.
 */
export function lifetimeCommand(
  spec: Pick<SandboxSpec, 'maxLifetimeSeconds'>,
): string {
  return `timeout --signal=TERM --kill-after=60 ${spec.maxLifetimeSeconds} ${RUNNER_COMMAND}`;
}
