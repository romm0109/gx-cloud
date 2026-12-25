import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { KubeRequest, KubeResponse } from './kube-api.js';
import {
  CA_DIR,
  lifetimeCommand,
  SANDBOX_HOME,
  SANDBOX_WORKDIR,
} from './runner-env.js';
import {
  openshiftCapabilities,
  parseJob,
  PauseNotSupported,
  sandboxSuffix,
  type ListedSandbox,
  type SandboxCapabilities,
  type SandboxProvider,
  type SandboxSpec,
  type SandboxState,
} from './types.js';

/** The runner's container in a sandbox pod. */
export const SANDBOX_CONTAINER_NAME = 'runner';
/** Every sandbox pod has the label `app=gx-sandbox`. */
export const SANDBOX_APP_LABEL = 'gx-sandbox';

const LABEL_RUN = 'gx_run_id';
const LABEL_GENERATION = 'gx_generation';
const LABEL_JOB = 'gx_job';
/** Only on slice and demo sandboxes that have a slot. */
const LABEL_SLICE = 'gx_slice';

/** A pod's name is also its hostname: a DNS label, at most 63 characters. */
export const POD_NAME_MAX = 63;
/** From SIGTERM to SIGKILL when a pod is deleted: the runner saves a checkpoint and exits. */
const GRACE_SECONDS = 60;
/**
 * Added to the lifetime for the pod's own deadline, which counts from before the image pull. The
 * runner's `timeout` ends the sandbox first; the deadline ends a pod where that didn't work.
 */
const DEADLINE_SLACK_SECONDS = 1800;
/** The end of a runner log kept when its pod is deleted. */
const LOG_TAIL_LINES = 100_000;
const LOG_MAX_BYTES = 16 * 1024 * 1024;

export interface OpenShiftSandboxProviderOptions {
  /** The project sandbox pods run in (`OPENSHIFT_SANDBOX_NAMESPACE`). */
  namespace: string;
  /** The runner image (`OPENSHIFT_SANDBOX_IMAGE`). */
  image: string;
  /** The pods' service account, which has no permissions (`OPENSHIFT_SANDBOX_SERVICE_ACCOUNT`). */
  serviceAccount: string;
  /** `kata` runs each pod in its own VM (`OPENSHIFT_SANDBOX_RUNTIME_CLASS`). */
  runtimeClass?: string;
  /** A ConfigMap with CA certificates to trust (`OPENSHIFT_SANDBOX_CA_CONFIGMAP`). */
  caConfigMap?: string;
  /** Where a destroyed sandbox's runner log is kept: `<logDir>/<pod>.log`. */
  logDir: string;
  api: KubeRequest;
}

interface Pod {
  metadata?: {
    name?: string;
    creationTimestamp?: string;
    labels?: Record<string, string>;
  };
  status?: { phase?: string };
}

/**
 * The pod's name: `gx-<runId>[-<job>-<slot>]-g<gen>`. One that isn't a DNS label of at most 63
 * characters is cleaned, cut, and ends with a hash of the original, so two never collide.
 */
export function podName(
  runId: string,
  generation: number,
  job?: string,
  slot?: string,
): string {
  const name = `gx-${runId}${sandboxSuffix(job, slot)}-g${generation}`;
  const clean = name.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  if (clean === name && name.length <= POD_NAME_MAX) return name;
  const hash = createHash('sha256').update(name).digest('hex').slice(0, 10);
  return `${clean.slice(0, POD_NAME_MAX - hash.length - 1)}-${hash}`;
}

const ok = (r: KubeResponse) => r.status >= 200 && r.status < 300;

/** The API's own words for a failure (`Status.message`), without the rest of the body. */
function reasonOf(r: KubeResponse): string {
  try {
    const message = (JSON.parse(r.body) as { message?: unknown }).message;
    if (typeof message === 'string' && message)
      return `${r.status}: ${message}`;
  } catch {
    /* not JSON */
  }
  return String(r.status);
}

const stateOf = (pod: Pod): SandboxState =>
  pod.status?.phase === 'Succeeded' || pod.status?.phase === 'Failed'
    ? 'stopped'
    : 'running';

/**
 * Each sandbox is one pod in a project of its own (`deploy/openshift/setup`). The project's
 * network policies let the pods reach only our server, their service account has no permissions and
 * no token is mounted. A pod shares its node's kernel, unless `runtimeClass` is a Kata one.
 * A pod can't be paused.
 */
export class OpenShiftSandboxProvider implements SandboxProvider {
  readonly capabilities: SandboxCapabilities;
  private readonly opts: OpenShiftSandboxProviderOptions;
  private readonly logDir: string;
  private readonly idPrefix: string;

  constructor(opts: OpenShiftSandboxProviderOptions) {
    this.opts = opts;
    this.logDir = resolve(opts.logDir);
    this.idPrefix = `pod/${opts.namespace}/`;
    this.capabilities = openshiftCapabilities(opts.runtimeClass);
  }

  /** The pod `providerId` (`pod/<namespace>/<name>`) names, or null for another provider's id. */
  private podOf(providerId: string): string | null {
    if (!providerId.startsWith(this.idPrefix)) return null;
    const name = providerId.slice(this.idPrefix.length);
    return /^[a-z0-9][a-z0-9-]*$/.test(name) ? name : null;
  }

  private path(name = ''): string {
    const pods = `/api/v1/namespaces/${this.opts.namespace}/pods`;
    return name ? `${pods}/${name}` : pods;
  }

  /** The pod `create` asks for. */
  pod(spec: SandboxSpec) {
    const env = Object.entries({
      HOME: SANDBOX_HOME,
      ...spec.env,
      GX_WORKDIR: SANDBOX_WORKDIR,
      // Kubernetes reads `$(NAME)` in a value as a reference; `$$` is a plain `$`.
    }).map(([name, value]) => ({ name, value: value.replaceAll('$', '$$$$') }));
    const size = {
      cpu: `${Math.round((spec.resources.cpu / 1024) * 1000)}m`,
      memory: `${spec.resources.memoryMb}Mi`,
      'ephemeral-storage': `${spec.resources.diskGb}Gi`,
    };
    return {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: podName(spec.runId, spec.generation, spec.job, spec.slot),
        labels: {
          app: SANDBOX_APP_LABEL,
          [LABEL_RUN]: spec.runId,
          [LABEL_GENERATION]: String(spec.generation),
          [LABEL_JOB]: spec.job ?? 'main',
          ...(spec.slot ? { [LABEL_SLICE]: spec.slot } : {}),
        },
      },
      spec: {
        restartPolicy: 'Never',
        serviceAccountName: this.opts.serviceAccount,
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        ...(this.opts.runtimeClass
          ? { runtimeClassName: this.opts.runtimeClass }
          : {}),
        activeDeadlineSeconds: spec.maxLifetimeSeconds + DEADLINE_SLACK_SECONDS,
        terminationGracePeriodSeconds: GRACE_SECONDS,
        // No user ID: OpenShift's default policy (`restricted-v2`) gives the project's own. The
        // image's files are writable for group 0, which every such user is in.
        securityContext: {
          runAsNonRoot: true,
          seccompProfile: { type: 'RuntimeDefault' },
        },
        containers: [
          {
            name: SANDBOX_CONTAINER_NAME,
            image: this.opts.image,
            // `:latest` moves with each runner deploy.
            imagePullPolicy: 'Always',
            // `timeout` ends the runner at the sandbox's lifetime even if the server never deletes the pod.
            command: ['sh', '-c', `exec ${lifetimeCommand(spec)}`],
            workingDir: SANDBOX_WORKDIR,
            env,
            resources: { requests: size, limits: size },
            ...(this.opts.caConfigMap
              ? {
                  volumeMounts: [
                    { name: 'ca', mountPath: CA_DIR, readOnly: true },
                  ],
                }
              : {}),
            securityContext: {
              allowPrivilegeEscalation: false,
              capabilities: { drop: ['ALL'] },
            },
          },
        ],
        ...(this.opts.caConfigMap
          ? {
              volumes: [
                { name: 'ca', configMap: { name: this.opts.caConfigMap } },
              ],
            }
          : {}),
      },
    };
  }

  async create(
    spec: SandboxSpec,
  ): Promise<{ providerId: string; logRef: string }> {
    const pod = this.pod(spec);
    const res = await this.opts.api('POST', this.path(), pod);
    if (!ok(res))
      throw new Error(
        `OpenShift could not start the sandbox for run ${spec.runId}: ${reasonOf(res)}`,
      );
    const { name } = pod.metadata;
    return {
      providerId: `${this.idPrefix}${name}`,
      logRef: join(this.logDir, `${name}.log`),
    };
  }

  async findByTags(
    runId: string,
    generation: number,
    job?: 'main' | 'slice' | 'demo',
    slot?: string,
  ): Promise<{ providerId: string; state: SandboxState } | null> {
    const pod = await this.get(podName(runId, generation, job, slot));
    return pod?.metadata?.name
      ? {
          providerId: `${this.idPrefix}${pod.metadata.name}`,
          state: stateOf(pod),
        }
      : null;
  }

  async state(providerId: string): Promise<SandboxState> {
    // A sandbox from another provider (the server switched providers) is gone as far as this one knows.
    const name = this.podOf(providerId);
    if (!name) return 'missing';
    const pod = await this.get(name);
    return pod ? stateOf(pod) : 'missing';
  }

  async pause(_providerId: string): Promise<void> {
    throw new PauseNotSupported('openshift');
  }

  async resume(_providerId: string): Promise<void> {
    throw new PauseNotSupported('openshift');
  }

  /**
   * Keeps the runner's log in `logDir`, then deletes the pod, which gets SIGTERM and 60 s to exit.
   * A foreign id and a pod that is gone are fine.
   */
  async destroy(providerId: string): Promise<void> {
    const name = this.podOf(providerId);
    if (!name) return;
    try {
      const log = await this.opts.api(
        'GET',
        `${this.path(name)}/log?container=${SANDBOX_CONTAINER_NAME}&timestamps=true&tailLines=${LOG_TAIL_LINES}&limitBytes=${LOG_MAX_BYTES}`,
      );
      if (ok(log)) {
        await mkdir(this.logDir, { recursive: true });
        await writeFile(join(this.logDir, `${name}.log`), log.body);
      }
    } catch {
      /* a log that can't be kept must not keep the pod alive */
    }
    const res = await this.opts.api('DELETE', this.path(name));
    if (!ok(res) && res.status !== 404)
      throw new Error(
        `OpenShift could not delete pod ${name}: ${reasonOf(res)}`,
      );
  }

  async list(): Promise<ListedSandbox[]> {
    const res = await this.opts.api(
      'GET',
      `${this.path()}?labelSelector=${encodeURIComponent(`app=${SANDBOX_APP_LABEL}`)}`,
    );
    if (!ok(res))
      throw new Error(
        `OpenShift could not list the sandbox pods: ${reasonOf(res)}`,
      );
    const found: ListedSandbox[] = [];
    for (const { metadata } of (JSON.parse(res.body) as { items?: Pod[] })
      .items ?? []) {
      const labels = metadata?.labels ?? {};
      const runId = labels[LABEL_RUN];
      const generation = Number.parseInt(labels[LABEL_GENERATION] ?? '', 10);
      if (metadata?.name && runId && Number.isInteger(generation))
        found.push({
          providerId: `${this.idPrefix}${metadata.name}`,
          runId,
          generation,
          job: parseJob(labels[LABEL_JOB]),
          sliceId: labels[LABEL_SLICE] ?? null,
        });
    }
    return found;
  }

  private async get(name: string): Promise<Pod | null> {
    const res = await this.opts.api('GET', this.path(name));
    if (res.status === 404) return null;
    if (!ok(res))
      throw new Error(`OpenShift could not read pod ${name}: ${reasonOf(res)}`);
    return JSON.parse(res.body) as Pod;
  }
}
