import {
  DescribeTasksCommand,
  ECSClient,
  InvalidParameterException,
  ListTasksCommand,
  RunTaskCommand,
  StopTaskCommand,
  type Task,
} from '@aws-sdk/client-ecs';
import { mockClient } from 'aws-sdk-client-mock';
import {
  ecsStartedBy,
  EcsSandboxProvider,
  SANDBOX_CONTAINER_NAME,
  STARTED_BY_MAX,
} from './ecs.js';
import { PauseNotSupported, type SandboxSpec } from './types.js';

const RUN = '0190f5a2-1111-7000-8000-000000000001';
const SLICE = '0190f5a2-2222-7000-8000-00000000abcd';
const ARN_PREFIX = 'arn:aws:ecs:eu-west-1:123456789012:task/gx-sandboxes/';
const arn = (id: string) => `${ARN_PREFIX}${id}`;

const spec = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  runId: RUN,
  generation: 1,
  env: { GX_RUN_ID: RUN, GX_RUN_TOKEN: 'gxr_secret_token' },
  allowOut: ['api.gx.example'],
  maxLifetimeSeconds: 172_800,
  resources: { cpu: 2048, memoryMb: 4096, diskGb: 20 },
  ...over,
});

const tags = (
  runId: string,
  generation: number,
  job = 'main',
  slice = '-',
) => [
  { key: 'gx_run_id', value: runId },
  { key: 'gx_generation', value: String(generation) },
  { key: 'gx_job', value: job },
  { key: 'gx_slice', value: slice },
];

const ecs = mockClient(ECSClient);
let provider: EcsSandboxProvider;

beforeEach(() => {
  ecs.reset();
  provider = new EcsSandboxProvider({
    cluster: 'gx-sandboxes',
    taskDefinition: 'gx-sandbox:7',
    subnets: ['subnet-a', 'subnet-b'],
    securityGroups: ['sg-1'],
    region: 'eu-west-1',
    client: new ECSClient({ region: 'eu-west-1' }),
  });
});

describe('EcsSandboxProvider', () => {
  describe('create', () => {
    it('runs one Fargate task in private subnets, sized, tagged and under timeout', async () => {
      ecs.on(RunTaskCommand).resolves({ tasks: [{ taskArn: arn('t1') }] });
      const out = await provider.create(
        spec({ job: 'slice', slot: SLICE, generation: 2 }),
      );
      expect(out).toEqual({
        providerId: arn('t1'),
        logRef: `sandbox/${SANDBOX_CONTAINER_NAME}/t1`,
      });

      const input = ecs.commandCalls(RunTaskCommand)[0]!.args[0].input;
      expect(input).toMatchObject({
        cluster: 'gx-sandboxes',
        taskDefinition: 'gx-sandbox:7',
        launchType: 'FARGATE',
        enableECSManagedTags: true,
        networkConfiguration: {
          awsvpcConfiguration: {
            subnets: ['subnet-a', 'subnet-b'],
            securityGroups: ['sg-1'],
            assignPublicIp: 'DISABLED',
          },
        },
        overrides: { cpu: '2048', memory: '4096' },
        startedBy: `gx-${RUN}-slice-00000000abcd-g2`,
      });
      expect(input.propagateTags).toBeUndefined();
      expect(input.overrides!.ephemeralStorage).toBeUndefined();
      expect(input.tags).toEqual(tags(RUN, 2, 'slice', SLICE));

      const container = input.overrides!.containerOverrides![0]!;
      expect(container.name).toBe('runner');
      expect(container.environment).toEqual(
        expect.arrayContaining([
          { name: 'GX_RUN_ID', value: RUN },
          { name: 'GX_RUN_TOKEN', value: 'gxr_secret_token' },
          { name: 'GX_WORKDIR', value: '/home/user/work' },
        ]),
      );
      expect(container.command!.slice(0, 2)).toEqual(['sh', '-c']);
      expect(container.command![2]).toMatch(/^exec /);
      expect(container.command![2]).toContain(
        'timeout --signal=TERM --kill-after=60 172800',
      );
    });

    it('tags a main sandbox `main` with a placeholder slice', async () => {
      ecs.on(RunTaskCommand).resolves({ tasks: [{ taskArn: arn('t1') }] });
      await provider.create(spec());
      const input = ecs.commandCalls(RunTaskCommand)[0]!.args[0].input;
      expect(input.tags).toEqual(tags(RUN, 1));
      expect(input.startedBy).toBe(`gx-${RUN}-g1`);
      expect(input.tags!.every((t) => t.value)).toBe(true);
    });

    it('asks for ephemeral storage only above 20 GiB', async () => {
      ecs.on(RunTaskCommand).resolves({ tasks: [{ taskArn: arn('t1') }] });
      await provider.create(
        spec({ resources: { cpu: 1024, memoryMb: 2048, diskGb: 21 } }),
      );
      const input = ecs.commandCalls(RunTaskCommand)[0]!.args[0].input;
      expect(input.overrides).toMatchObject({
        cpu: '1024',
        memory: '2048',
        ephemeralStorage: { sizeInGiB: 21 },
      });
    });

    it('refuses overrides over 8192 bytes before calling AWS', async () => {
      await expect(
        provider.create(spec({ env: { BIG: 'x'.repeat(9000) } })),
      ).rejects.toThrow(new RegExp(`run ${RUN}.* \\d{4,} bytes`));
      expect(ecs.calls()).toHaveLength(0);
    });

    it('names the run and the reason of a failures[] entry', async () => {
      const failure = {
        arn: 'arn:aws:ecs:eu-west-1:123456789012:cluster/gx-sandboxes',
        reason: 'Capacity is unavailable at this time',
        detail: 'try again later',
      };
      ecs.on(RunTaskCommand).resolves({ tasks: [], failures: [failure] });
      const err = await provider.create(spec()).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain(RUN);
      expect((err as Error).message).toContain(
        'Capacity is unavailable at this time',
      );
      expect((err as Error).cause).toEqual(failure);
    });

    it('names the run and the reason of an SDK error', async () => {
      const sdkErr = new InvalidParameterException({
        message: 'You have reached the limit on the number of tasks you can run concurrently',
        $metadata: {},
      });
      ecs.on(RunTaskCommand).rejects(sdkErr);
      const err = await provider.create(spec()).catch((e: Error) => e);
      expect((err as Error).message).toContain(RUN);
      expect((err as Error).message).toContain(
        'limit on the number of tasks',
      );
      expect((err as Error).cause).toBe(sdkErr);
    });
  });

  describe('startedBy', () => {
    it('is the plain name when short enough', () => {
      expect(ecsStartedBy(RUN, 3)).toBe(`gx-${RUN}-g3`);
    });

    it('shortens a long name stably, within 128 characters, keeping slots apart', () => {
      const longRun = 'r'.repeat(150);
      const a = ecsStartedBy(longRun, 1, 'slice', 'slot-aaaaaaaaaaaa');
      const b = ecsStartedBy(longRun, 1, 'slice', 'slot-bbbbbbbbbbbb');
      expect(a.length).toBeLessThanOrEqual(STARTED_BY_MAX);
      expect(b.length).toBeLessThanOrEqual(STARTED_BY_MAX);
      expect(ecsStartedBy(longRun, 1, 'slice', 'slot-aaaaaaaaaaaa')).toBe(a);
      expect(a).not.toBe(b);
      expect(a).toMatch(/^gx-r+-[0-9a-f]{16}$/);
    });
  });

  describe('state', () => {
    const describeAs = (task: Partial<Task> | null, reason?: string) =>
      ecs.on(DescribeTasksCommand).resolves({
        tasks: task ? [{ taskArn: arn('t1'), ...task }] : [],
        failures: reason ? [{ arn: arn('t1'), reason }] : [],
      });

    it.each([
      ['PROVISIONING', 'running'],
      ['PENDING', 'running'],
      ['ACTIVATING', 'running'],
      ['RUNNING', 'running'],
      ['DEACTIVATING', 'stopped'],
      ['STOPPING', 'stopped'],
      ['DEPROVISIONING', 'stopped'],
      ['STOPPED', 'stopped'],
    ])('maps %s to %s', async (lastStatus, expected) => {
      describeAs({ lastStatus });
      expect(await provider.state(arn('t1'))).toBe(expected);
    });

    it('is missing on a MISSING failure or no task', async () => {
      describeAs(null, 'MISSING');
      expect(await provider.state(arn('t1'))).toBe('missing');
      ecs.reset();
      describeAs(null);
      expect(await provider.state(arn('t1'))).toBe('missing');
    });

    it('is missing for an id that is not a task of this cluster, without calling AWS', async () => {
      expect(await provider.state(`gx-${RUN}-g1`)).toBe('missing');
      expect(
        await provider.state(
          'arn:aws:ecs:eu-west-1:123456789012:task/other-cluster/t1',
        ),
      ).toBe('missing');
      expect(ecs.calls()).toHaveLength(0);
    });
  });

  describe('findByTags', () => {
    it('returns the newest running task whose tags match', async () => {
      const startedBy = `gx-${RUN}-slice-00000000abcd-g2`;
      ecs
        .on(ListTasksCommand, { startedBy, desiredStatus: 'RUNNING' })
        .resolves({ taskArns: [arn('old'), arn('new'), arn('other')] });
      ecs.on(DescribeTasksCommand).resolves({
        tasks: [
          {
            taskArn: arn('old'),
            lastStatus: 'RUNNING',
            createdAt: new Date('2026-12-01T00:00:00Z'),
            tags: tags(RUN, 2, 'slice', SLICE),
          },
          {
            taskArn: arn('new'),
            lastStatus: 'PENDING',
            createdAt: new Date('2026-12-02T00:00:00Z'),
            tags: tags(RUN, 2, 'slice', SLICE),
          },
          {
            taskArn: arn('other'),
            lastStatus: 'RUNNING',
            createdAt: new Date('2026-12-03T00:00:00Z'),
            tags: tags(RUN, 2, 'slice', 'another-slice'),
          },
        ],
      });
      expect(await provider.findByTags(RUN, 2, 'slice', SLICE)).toEqual({
        providerId: arn('new'),
        state: 'running',
      });
      const describe = ecs.commandCalls(DescribeTasksCommand)[0]!.args[0].input;
      expect(describe.include).toEqual(['TAGS']);
      expect(ecs.commandCalls(ListTasksCommand)).toHaveLength(1);
    });

    it('falls back to stopped tasks, and returns null when none match', async () => {
      const startedBy = `gx-${RUN}-g1`;
      ecs
        .on(ListTasksCommand, { startedBy, desiredStatus: 'RUNNING' })
        .resolves({ taskArns: [] })
        .on(ListTasksCommand, { startedBy, desiredStatus: 'STOPPED' })
        .resolves({ taskArns: [arn('s1')] });
      ecs.on(DescribeTasksCommand).resolves({
        tasks: [
          { taskArn: arn('s1'), lastStatus: 'STOPPED', tags: tags(RUN, 1) },
        ],
      });
      expect(await provider.findByTags(RUN, 1)).toEqual({
        providerId: arn('s1'),
        state: 'stopped',
      });
      const statuses = ecs
        .commandCalls(ListTasksCommand)
        .map((c) => c.args[0].input.desiredStatus);
      expect(statuses).toEqual(['RUNNING', 'STOPPED']);

      ecs.reset();
      ecs.on(ListTasksCommand).resolves({ taskArns: [] });
      expect(await provider.findByTags(RUN, 1)).toBeNull();
    });
  });

  describe('destroy', () => {
    it('stops the task with a reason', async () => {
      ecs.on(StopTaskCommand).resolves({});
      await provider.destroy(arn('t1'));
      expect(ecs.commandCalls(StopTaskCommand)[0]!.args[0].input).toEqual({
        cluster: 'gx-sandboxes',
        task: arn('t1'),
        reason: 'gx destroy',
      });
    });

    it('is fine with a task ECS does not know, and a foreign id', async () => {
      ecs.on(StopTaskCommand).rejects(
        new InvalidParameterException({
          message: 'The referenced task was not found.',
          $metadata: {},
        }),
      );
      await expect(provider.destroy(arn('gone'))).resolves.toBeUndefined();
      await expect(provider.destroy(`gx-${RUN}-g1`)).resolves.toBeUndefined();
      expect(ecs.commandCalls(StopTaskCommand)).toHaveLength(1);
    });

    it('rethrows other errors', async () => {
      ecs.on(StopTaskCommand).rejects(new Error('throttled'));
      await expect(provider.destroy(arn('t1'))).rejects.toThrow('throttled');
    });
  });

  describe('list', () => {
    it('lists both desired statuses across pages and describes in batches of 100', async () => {
      const running = Array.from({ length: 150 }, (_, i) => arn(`r${i}`));
      ecs
        .on(ListTasksCommand, { desiredStatus: 'RUNNING', nextToken: undefined })
        .resolves({ taskArns: running.slice(0, 100), nextToken: 'p2' })
        .on(ListTasksCommand, { desiredStatus: 'RUNNING', nextToken: 'p2' })
        .resolves({ taskArns: running.slice(100) })
        .on(ListTasksCommand, { desiredStatus: 'STOPPED' })
        .resolves({ taskArns: [arn('s0')] });
      ecs.on(DescribeTasksCommand).callsFake(({ tasks }: { tasks: string[] }) => ({
        tasks: tasks.map((taskArn) =>
          taskArn === arn('s0')
            ? {
                taskArn,
                lastStatus: 'STOPPED',
                tags: tags(RUN, 3, 'demo', SLICE),
              }
            : taskArn === arn('r0')
              ? { taskArn, lastStatus: 'RUNNING', tags: [] }
              : { taskArn, lastStatus: 'RUNNING', tags: tags(RUN, 1) },
        ),
      }));

      const listed = await provider.list();
      expect(listed).toHaveLength(150); // r0 has no gx tags
      expect(listed).toContainEqual({
        providerId: arn('r1'),
        runId: RUN,
        generation: 1,
        job: 'main',
        sliceId: null,
      });
      expect(listed).toContainEqual({
        providerId: arn('s0'),
        runId: RUN,
        generation: 3,
        job: 'demo',
        sliceId: SLICE,
      });

      const lists = ecs.commandCalls(ListTasksCommand).map((c) => c.args[0].input);
      expect(lists).toHaveLength(3);
      for (const l of lists)
        expect(l).toMatchObject({ cluster: 'gx-sandboxes', family: 'gx-sandbox' });
      const batches = ecs
        .commandCalls(DescribeTasksCommand)
        .map((c) => c.args[0].input);
      expect(batches.map((b) => b.tasks!.length)).toEqual([100, 51]);
      for (const b of batches) expect(b.include).toEqual(['TAGS']);
    });
  });

  it('cannot pause or resume', async () => {
    await expect(provider.pause(arn('t1'))).rejects.toBeInstanceOf(
      PauseNotSupported,
    );
    await expect(provider.resume(arn('t1'))).rejects.toBeInstanceOf(
      PauseNotSupported,
    );
    expect(ecs.calls()).toHaveLength(0);
  });

  it('declares VM isolation, enforced egress and lifetime, and no pause', () => {
    expect(provider.capabilities).toEqual({
      isolation: 'vm',
      enforcesEgress: true,
      enforcesLifetime: true,
      pause: 'none',
    });
  });
});
