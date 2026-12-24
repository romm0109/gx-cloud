import { createHash } from 'node:crypto';
import {
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  RunTaskCommand,
  StopTaskCommand,
  type DesiredStatus,
  type Failure,
  type Tag,
  type Task,
  type TaskOverride,
} from '@aws-sdk/client-ecs';
import { lifetimeCommand, SANDBOX_WORKDIR } from './runner-env.js';
import {
  parseJob,
  PauseNotSupported,
  SANDBOX_CAPABILITIES,
  sandboxSuffix,
  type ListedSandbox,
  type SandboxCapabilities,
  type SandboxProvider,
  type SandboxSpec,
  type SandboxState,
} from './types.js';

/** The runner's container in the sandbox task definition; the Terraform uses the same name. */
export const SANDBOX_CONTAINER_NAME = 'runner';

const TAG_RUN = 'gx_run_id';
const TAG_GENERATION = 'gx_generation';
const TAG_JOB = 'gx_job';
const TAG_SLICE = 'gx_slice';
/** `gx_slice` of a sandbox without a slot: ECS rejects empty tag values on some APIs. */
const NO_SLICE = '-';

/** ECS's limits: `startedBy` length, and the JSON size of a task's `overrides`. */
export const STARTED_BY_MAX = 128;
export const OVERRIDES_MAX_BYTES = 8192;
/** Ephemeral storage a Fargate task gets without asking for more (GiB). */
const DEFAULT_DISK_GB = 20;
/** `DescribeTasks` takes at most this many tasks per call. */
const DESCRIBE_BATCH = 100;

const RUNNING_STATUSES = new Set([
  'PROVISIONING',
  'PENDING',
  'ACTIVATING',
  'RUNNING',
]);

export interface EcsSandboxProviderOptions {
  /** The cluster's name or ARN (`ECS_CLUSTER`). */
  cluster: string;
  /** The sandbox task definition: family, `family:revision` or ARN (`ECS_SANDBOX_TASK_DEFINITION`). */
  taskDefinition: string;
  subnets: string[];
  securityGroups: string[];
  region: string;
  /** Tests pass a fake; otherwise a client on the default credential chain. */
  client?: ECSClient;
}

/**
 * `startedBy` for a sandbox: `gx-<runId>[-<job>-<slot>]-g<gen>`. Over ECS's 128 characters it is
 * cut and ends with a hash of the whole name, so it stays stable and tells sandboxes apart.
 */
export function ecsStartedBy(
  runId: string,
  generation: number,
  job?: string,
  slot?: string,
): string {
  const name = `gx-${runId}${sandboxSuffix(job, slot)}-g${generation}`;
  if (name.length <= STARTED_BY_MAX) return name;
  const hash = createHash('sha256').update(name).digest('hex').slice(0, 16);
  return `${name.slice(0, STARTED_BY_MAX - hash.length - 1)}-${hash}`;
}

/** The family of a task definition given as family, `family:revision` or ARN. */
function familyOf(taskDefinition: string): string {
  const afterSlash = taskDefinition.includes(':task-definition/')
    ? taskDefinition.slice(taskDefinition.indexOf(':task-definition/') + 17)
    : taskDefinition;
  return afterSlash.split(':')[0]!;
}

/** The cluster's name, given its name or ARN. */
function clusterNameOf(cluster: string): string {
  const i = cluster.indexOf(':cluster/');
  return i >= 0 ? cluster.slice(i + 9) : cluster;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const tagValue = (tags: Tag[] | undefined, key: string) =>
  tags?.find((t) => t.key === key)?.value;

const stateOf = (task: Task): SandboxState =>
  RUNNING_STATUSES.has(task.lastStatus ?? '') ? 'running' : 'stopped';

/** The reason of an ECS failure or SDK error, for messages. */
function reasonOf(f: Failure): string {
  return [f.reason, f.detail].filter(Boolean).join(': ') || 'unknown reason';
}

/**
 * Each sandbox is one ECS task on Fargate (PRD R2): its own micro-VM in private subnets, with no
 * public IP, its egress limited by the security groups and the VPC's firewall. The runner runs
 * under `timeout`, so the task ends by itself after the lifetime. Fargate can't pause a task.
 */
export class EcsSandboxProvider implements SandboxProvider {
  readonly capabilities: SandboxCapabilities = SANDBOX_CAPABILITIES.ecs;
  private readonly cluster: string;
  private readonly taskDefinition: string;
  private readonly family: string;
  private readonly subnets: string[];
  private readonly securityGroups: string[];
  private readonly client: ECSClient;
  private readonly arnRe: RegExp;

  constructor(opts: EcsSandboxProviderOptions) {
    this.cluster = opts.cluster;
    this.taskDefinition = opts.taskDefinition;
    this.family = familyOf(opts.taskDefinition);
    this.subnets = opts.subnets;
    this.securityGroups = opts.securityGroups;
    this.client = opts.client ?? new ECSClient({ region: opts.region });
    this.arnRe = new RegExp(
      `^arn:aws[\\w-]*:ecs:[\\w-]+:\\d+:task/${escapeRe(clusterNameOf(opts.cluster))}/[\\w-]+$`,
    );
  }

  /** Whether `providerId` is a task ARN of this cluster (not, say, a docker container's name). */
  private ours(providerId: string): boolean {
    return this.arnRe.test(providerId);
  }

  async create(
    spec: SandboxSpec,
  ): Promise<{ providerId: string; logRef: string }> {
    const environment = Object.entries({
      ...spec.env,
      GX_WORKDIR: SANDBOX_WORKDIR,
    }).map(([name, value]) => ({ name, value }));
    const overrides: TaskOverride = {
      cpu: String(spec.resources.cpu),
      memory: String(spec.resources.memoryMb),
      ...(spec.resources.diskGb > DEFAULT_DISK_GB
        ? { ephemeralStorage: { sizeInGiB: spec.resources.diskGb } }
        : {}),
      containerOverrides: [
        {
          name: SANDBOX_CONTAINER_NAME,
          environment,
          // `timeout` ends the runner at the sandbox's lifetime even if the server never stops it.
          command: ['sh', '-c', `exec ${lifetimeCommand(spec)}`],
        },
      ],
    };
    const size = Buffer.byteLength(JSON.stringify(overrides));
    if (size > OVERRIDES_MAX_BYTES) {
      throw new Error(
        `The ECS overrides for run ${spec.runId}'s sandbox are ${size} bytes, over ECS's ${OVERRIDES_MAX_BYTES}-byte limit.`,
      );
    }

    let tasks: Task[] | undefined;
    let failures: Failure[] | undefined;
    try {
      ({ tasks, failures } = await this.client.send(
        new RunTaskCommand({
          cluster: this.cluster,
          taskDefinition: this.taskDefinition,
          launchType: 'FARGATE',
          count: 1,
          networkConfiguration: {
            awsvpcConfiguration: {
              subnets: this.subnets,
              securityGroups: this.securityGroups,
              assignPublicIp: 'DISABLED',
            },
          },
          overrides,
          tags: [
            { key: TAG_RUN, value: spec.runId },
            { key: TAG_GENERATION, value: String(spec.generation) },
            { key: TAG_JOB, value: spec.job ?? 'main' },
            { key: TAG_SLICE, value: spec.slot || NO_SLICE },
          ],
          enableECSManagedTags: true,
          startedBy: ecsStartedBy(
            spec.runId,
            spec.generation,
            spec.job,
            spec.slot,
          ),
        }),
      ));
    } catch (err) {
      const e = err as Error;
      throw new Error(
        `ECS could not start the sandbox for run ${spec.runId}: ${e.name}: ${e.message}`,
        { cause: err },
      );
    }
    const failure = failures?.[0];
    if (failure) {
      throw new Error(
        `ECS could not start the sandbox for run ${spec.runId}: ${reasonOf(failure)}`,
        { cause: failure },
      );
    }
    const arn = tasks?.[0]?.taskArn;
    if (!arn) {
      throw new Error(
        `ECS could not start the sandbox for run ${spec.runId}: RunTask returned no task`,
      );
    }
    const taskId = arn.slice(arn.lastIndexOf('/') + 1);
    return {
      providerId: arn,
      logRef: `sandbox/${SANDBOX_CONTAINER_NAME}/${taskId}`,
    };
  }

  async findByTags(
    runId: string,
    generation: number,
    job?: 'main' | 'slice' | 'demo',
    slot?: string,
  ): Promise<{ providerId: string; state: SandboxState } | null> {
    const startedBy = ecsStartedBy(runId, generation, job, slot);
    for (const desiredStatus of ['RUNNING', 'STOPPED'] as const) {
      const arns = await this.listArns({ startedBy, desiredStatus });
      const matching = (await this.describe(arns)).filter(
        (t) =>
          tagValue(t.tags, TAG_RUN) === runId &&
          tagValue(t.tags, TAG_GENERATION) === String(generation) &&
          (tagValue(t.tags, TAG_JOB) ?? 'main') === (job ?? 'main') &&
          (tagValue(t.tags, TAG_SLICE) ?? NO_SLICE) === (slot || NO_SLICE),
      );
      const newest = matching.sort(
        (a, b) =>
          (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0),
      )[0];
      if (newest?.taskArn)
        return { providerId: newest.taskArn, state: stateOf(newest) };
    }
    return null;
  }

  async state(providerId: string): Promise<SandboxState> {
    // A sandbox from another provider (the server switched providers) is gone as far as this one knows.
    if (!this.ours(providerId)) return 'missing';
    const { tasks, failures } = await this.client.send(
      new DescribeTasksCommand({ cluster: this.cluster, tasks: [providerId] }),
    );
    const task = tasks?.find((t) => t.taskArn === providerId) ?? tasks?.[0];
    if (!task) {
      const failure = failures?.[0];
      if (!failure || failure.reason === 'MISSING') return 'missing';
      throw new Error(
        `ECS DescribeTasks failed for ${providerId}: ${reasonOf(failure)}`,
        { cause: failure },
      );
    }
    return stateOf(task);
  }

  async pause(_providerId: string): Promise<void> {
    throw new PauseNotSupported('ecs');
  }

  async resume(_providerId: string): Promise<void> {
    throw new PauseNotSupported('ecs');
  }

  /** Stops the task. A foreign id, a task ECS no longer knows and a stopped one are fine. */
  async destroy(providerId: string): Promise<void> {
    if (!this.ours(providerId)) return;
    try {
      await this.client.send(
        new StopTaskCommand({
          cluster: this.cluster,
          task: providerId,
          reason: 'gx destroy',
        }),
      );
    } catch (err) {
      const e = err as Error;
      if (
        /^(InvalidParameterException|ClientException)$/.test(e.name) &&
        /not found|does not exist|already stopped|is stopped/i.test(e.message)
      )
        return;
      throw err;
    }
  }

  async list(): Promise<ListedSandbox[]> {
    const arns: string[] = [];
    for (const desiredStatus of ['RUNNING', 'STOPPED'] as const)
      arns.push(...(await this.listArns({ family: this.family, desiredStatus })));
    const found: ListedSandbox[] = [];
    for (const task of await this.describe([...new Set(arns)])) {
      const runId = tagValue(task.tags, TAG_RUN);
      const generation = Number.parseInt(
        tagValue(task.tags, TAG_GENERATION) ?? '',
        10,
      );
      const slice = tagValue(task.tags, TAG_SLICE);
      if (task.taskArn && runId && Number.isInteger(generation))
        found.push({
          providerId: task.taskArn,
          runId,
          generation,
          job: parseJob(tagValue(task.tags, TAG_JOB)),
          sliceId: slice && slice !== NO_SLICE ? slice : null,
        });
    }
    return found;
  }

  /** Every task ARN `ListTasks` returns for the filter, across pages. */
  private async listArns(filter: {
    startedBy?: string;
    family?: string;
    desiredStatus: DesiredStatus;
  }): Promise<string[]> {
    const arns: string[] = [];
    let nextToken: string | undefined;
    do {
      const page = await this.client.send(
        new ListTasksCommand({ cluster: this.cluster, ...filter, nextToken }),
      );
      arns.push(...(page.taskArns ?? []));
      nextToken = page.nextToken;
    } while (nextToken);
    return arns;
  }

  /** The tasks with their tags, described in batches of 100. */
  private async describe(arns: string[]): Promise<Task[]> {
    const tasks: Task[] = [];
    for (let i = 0; i < arns.length; i += DESCRIBE_BATCH) {
      const out = await this.client.send(
        new DescribeTasksCommand({
          cluster: this.cluster,
          tasks: arns.slice(i, i + DESCRIBE_BATCH),
          include: ['TAGS'],
        }),
      );
      tasks.push(...(out.tasks ?? []));
    }
    return tasks;
  }
}
