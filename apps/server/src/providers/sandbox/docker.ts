import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { lifetimeCommand, RUNNER_USER, SANDBOX_WORKDIR } from './runner-env.js';
import {
  parseJob,
  SANDBOX_CAPABILITIES,
  sandboxSuffix,
  type ListedSandbox,
  type SandboxCapabilities,
  type SandboxProvider,
  type SandboxSpec,
  type SandboxState,
} from './types.js';

const LABEL_RUN = 'gx_run_id';
const LABEL_GENERATION = 'gx_generation';
const LABEL_JOB = 'gx_job';
const LABEL_SLICE = 'gx_slice';

/**
 * Runs `docker <args>` and resolves with its stdout. Rejects with stderr in the message.
 * `env` is added to the CLI's environment (for `--env NAME` without a value).
 */
export type DockerExec = (
  args: string[],
  env?: Record<string, string>,
) => Promise<string>;

export const dockerCli: DockerExec = (args, env) =>
  new Promise((resolvePromise, reject) => {
    const opts = {
      maxBuffer: 16 * 1024 * 1024,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    };
    execFile('docker', args, opts, (err, stdout, stderr) => {
      // `docker logs` replays the container's stderr on its own stderr: the runner logs there.
      if (!err && args[0] === 'logs') {
        resolvePromise(String(stdout) + String(stderr));
        return;
      }
      if (err) {
        const detail = String(stderr || err.message).trim();
        reject(
          new Error(`docker ${args[0]} failed: ${detail}`, { cause: err }),
        );
        return;
      }
      resolvePromise(String(stdout));
    });
  });

const isMissing = (err: unknown) =>
  /no such (container|object)/i.test(String((err as Error)?.message ?? err));

/** A URL's loopback host (`localhost`, `127.0.0.1`, `[::1]`), also after `user:pass@`. */
const LOOPBACK_RE =
  /(\/\/(?:[^/@\s]*@)?)(localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/g;

/** `value` with every loopback URL host replaced by `hostAlias`, as a container sees the host. */
export function toHostAlias(value: string, hostAlias: string): string {
  return value.replace(LOOPBACK_RE, `$1${hostAlias}`);
}

export interface DockerSandboxProviderOptions {
  /** The runner image, built with `pnpm sandbox:image` (apps/runner/docker/README.md). */
  image: string;
  /** Where a destroyed sandbox's runner log is kept: `<logDir>/<providerId>.log`. */
  logDir: string;
  /** How the container reaches the host (Docker Desktop's `host.docker.internal`). */
  hostAlias?: string;
  exec?: DockerExec;
}

/**
 * Each sandbox is a Linux container from the runner image, running the built runner as `user`,
 * so Claude Code keeps its sign-in in a file. The docker CLI reaches the daemon named by
 * `DOCKER_HOST` (the self-hosted Docker host in production) from the process environment. URLs on `localhost` are rewritten to the host alias. Like the
 * local provider it can't enforce `allowOut`; the runner still gets `HTTPS_PROXY`.
 */
export class DockerSandboxProvider implements SandboxProvider {
  readonly capabilities: SandboxCapabilities = SANDBOX_CAPABILITIES.docker;
  private readonly image: string;
  private readonly logDir: string;
  private readonly hostAlias: string;
  private readonly docker: DockerExec;

  constructor(opts: DockerSandboxProviderOptions) {
    if (!opts.image)
      throw new Error('DOCKER_IMAGE is required with SANDBOX_PROVIDER=docker');
    this.image = opts.image;
    this.logDir = resolve(opts.logDir);
    this.hostAlias = opts.hostAlias ?? 'host.docker.internal';
    this.docker = opts.exec ?? dockerCli;
  }

  private name(
    runId: string,
    generation: number,
    job?: string,
    slot?: string,
  ): string {
    return `gx-${runId}${sandboxSuffix(job, slot)}-g${generation}`;
  }

  /** Whether `providerId` names one of this provider's containers (not, say, a local sandbox's folder). */
  private ours(providerId: string): boolean {
    return /^gx-[\w-]+-g\d+$/.test(providerId);
  }

  /** The spec's env, with loopback URLs pointed at the host. */
  containerEnv(spec: SandboxSpec): Record<string, string> {
    const env: Record<string, string> = { GX_WORKDIR: SANDBOX_WORKDIR };
    for (const [k, v] of Object.entries(spec.env))
      env[k] = toHostAlias(v, this.hostAlias);
    return env;
  }

  async create(
    spec: SandboxSpec,
  ): Promise<{ providerId: string; logRef: string }> {
    const providerId = this.name(
      spec.runId,
      spec.generation,
      spec.job,
      spec.slot,
    );
    const args = [
      'run',
      '--detach',
      '--name',
      providerId,
      '--label',
      `${LABEL_RUN}=${spec.runId}`,
      '--label',
      `${LABEL_GENERATION}=${spec.generation}`,
      '--label',
      `${LABEL_JOB}=${spec.job ?? 'main'}`,
      '--label',
      `${LABEL_SLICE}=${spec.slot ?? ''}`,
      // Linux Docker has no host.docker.internal unless it's mapped; Docker Desktop ignores this.
      '--add-host',
      `${this.hostAlias}:host-gateway`,
      '--user',
      RUNNER_USER,
      '--workdir',
      SANDBOX_WORKDIR,
    ];
    // Values go through the environment, not the command line, so `ps` never shows the run token.
    const env = this.containerEnv(spec);
    for (const k of Object.keys(env)) args.push('--env', k);
    // `timeout` ends the runner at the sandbox's lifetime even if the server never destroys it.
    args.push(this.image, 'sh', '-c', `exec ${lifetimeCommand(spec)}`);
    try {
      await this.docker(args, env);
    } catch (err) {
      if (
        /No such image|Unable to find image|pull access denied/i.test(
          String((err as Error).message),
        )
      ) {
        throw new Error(
          `Docker image \`${this.image}\` not found. Build it with \`pnpm sandbox:image\`. (run ${spec.runId})`,
          {
            cause: err,
          },
        );
      }
      throw err;
    }
    return { providerId, logRef: join(this.logDir, `${providerId}.log`) };
  }

  async findByTags(
    runId: string,
    generation: number,
    job?: 'main' | 'slice' | 'demo',
    slot?: string,
  ): Promise<{ providerId: string; state: SandboxState } | null> {
    const providerId = this.name(runId, generation, job, slot);
    const state = await this.state(providerId);
    return state === 'missing' ? null : { providerId, state };
  }

  async state(providerId: string): Promise<SandboxState> {
    // A sandbox from another provider (the server switched providers) is gone as far as this one knows.
    if (!this.ours(providerId)) return 'missing';
    let status: string;
    try {
      status = (
        await this.docker([
          'inspect',
          '--format',
          '{{.State.Status}}',
          providerId,
        ])
      ).trim();
    } catch (err) {
      if (isMissing(err)) return 'missing';
      throw err;
    }
    if (status === 'running' || status === 'created' || status === 'restarting')
      return 'running';
    if (status === 'paused') return 'paused';
    return 'stopped';
  }

  async pause(providerId: string): Promise<void> {
    if ((await this.state(providerId)) !== 'running') return;
    await this.docker(['pause', providerId]);
  }

  async resume(providerId: string): Promise<void> {
    if ((await this.state(providerId)) !== 'paused') return;
    await this.docker(['unpause', providerId]);
  }

  /** Keeps the runner's log in `logDir`, then removes the container. A missing one is fine. */
  async destroy(providerId: string): Promise<void> {
    if (!this.ours(providerId)) return;
    const id = providerId;
    try {
      const logs = await this.docker(['logs', '--timestamps', id]);
      await mkdir(this.logDir, { recursive: true });
      await writeFile(join(this.logDir, `${id}.log`), logs);
    } catch {
      /* no container or no logs: nothing to keep */
    }
    try {
      await this.docker(['rm', '--force', id]);
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
  }

  async list(): Promise<ListedSandbox[]> {
    const out = await this.docker([
      'ps',
      '--all',
      '--filter',
      `label=${LABEL_RUN}`,
      '--format',
      `{{.Names}}\t{{.Label "${LABEL_RUN}"}}\t{{.Label "${LABEL_GENERATION}"}}\t{{.Label "${LABEL_JOB}"}}\t{{.Label "${LABEL_SLICE}"}}`,
    ]);
    const found: ListedSandbox[] = [];
    for (const line of out.split('\n')) {
      const [providerId, runId, gen, job, slice] = line.trim().split('\t');
      const generation = Number.parseInt(gen ?? '', 10);
      // A container made before the job labels has none: `job` is null.
      if (providerId && runId && Number.isInteger(generation))
        found.push({
          providerId,
          runId,
          generation,
          job: parseJob(job),
          sliceId: slice && slice !== '<no value>' ? slice : null,
        });
    }
    return found;
  }
}
