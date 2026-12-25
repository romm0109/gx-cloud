import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inClusterApi, type KubeResponse } from './kube-api.js';
import {
  OpenShiftSandboxProvider,
  podName,
  POD_NAME_MAX,
  type OpenShiftSandboxProviderOptions,
} from './openshift.js';
import { PauseNotSupported, type SandboxSpec } from './types.js';

const RUN = '0190f5a2-1111-7000-8000-000000000001';
const SLICE = '0190f5a2-2222-7000-8000-00000000abcd';
const PODS = '/api/v1/namespaces/gx-sandboxes/pods';
const NAME = `gx-${RUN}-g1`;
const ID = `pod/gx-sandboxes/${NAME}`;

const spec = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  runId: RUN,
  generation: 1,
  env: { GX_RUN_ID: RUN, GX_RUN_TOKEN: 'gxr_secret_token' },
  allowOut: ['gx-gateway.gx.svc'],
  maxLifetimeSeconds: 172_800,
  resources: { cpu: 2048, memoryMb: 4096, diskGb: 20 },
  ...over,
});

let logDir: string;
let calls: { method: string; path: string; body?: unknown }[];
let answer: (method: string, path: string) => KubeResponse | Error;

const json = (status: number, body: unknown): KubeResponse => ({
  status,
  body: JSON.stringify(body),
});

const provider = (over: Partial<OpenShiftSandboxProviderOptions> = {}) =>
  new OpenShiftSandboxProvider({
    namespace: 'gx-sandboxes',
    image: 'registry/gx/gx-runner:latest',
    serviceAccount: 'gx-sandbox',
    logDir,
    api: async (method, path, body) => {
      calls.push({ method, path, body });
      const res = answer(method, path);
      if (res instanceof Error) throw res;
      return res;
    },
    ...over,
  });

beforeEach(() => {
  logDir = mkdtempSync(join(tmpdir(), 'gx-openshift-'));
  calls = [];
  answer = () => json(200, {});
});
afterEach(() => rmSync(logDir, { recursive: true, force: true }));

describe('podName', () => {
  it('names each of a run’s sandboxes', () => {
    expect(podName(RUN, 1)).toBe(NAME);
    expect(podName(RUN, 2, 'slice', SLICE)).toBe(
      `gx-${RUN}-slice-00000000abcd-g2`,
    );
  });

  it('stays a DNS label, and distinct, when the name is too long or has other characters', () => {
    const names = [
      podName(RUN, 1000, 'slice', SLICE),
      podName(RUN, 1001, 'slice', SLICE),
      podName('Run_A', 1),
      podName('run-a', 1),
    ];
    for (const n of names) {
      expect(n).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
      expect(n.length).toBeLessThanOrEqual(POD_NAME_MAX);
    }
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('create', () => {
  it('starts one locked-down pod with the spec’s env, size and lifetime', async () => {
    answer = () => json(201, {});
    expect(await provider().create(spec())).toEqual({
      providerId: ID,
      logRef: join(logDir, `${NAME}.log`),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', path: PODS });
    const pod = calls[0]!.body as ReturnType<OpenShiftSandboxProvider['pod']>;
    expect(pod.metadata.labels).toEqual({
      app: 'gx-sandbox',
      gx_run_id: RUN,
      gx_generation: '1',
      gx_job: 'main',
    });
    expect(pod.spec).toMatchObject({
      restartPolicy: 'Never',
      serviceAccountName: 'gx-sandbox',
      automountServiceAccountToken: false,
      securityContext: { runAsNonRoot: true },
    });
    // The project's own random user ID: a fixed one needs more than the default policy.
    expect(pod.spec.securityContext).not.toHaveProperty('runAsUser');
    expect(pod.spec).not.toHaveProperty('runtimeClassName');
    expect(pod.spec.activeDeadlineSeconds).toBeGreaterThan(172_800);
    const [c] = pod.spec.containers;
    expect(c!.command[2]).toMatch(/^exec timeout .* 172800 node /);
    expect(c!.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      capabilities: { drop: ['ALL'] },
    });
    const size = {
      cpu: '2000m',
      memory: '4096Mi',
      'ephemeral-storage': '20Gi',
    };
    expect(c!.resources).toEqual({ requests: size, limits: size });
    expect(c!.env).toEqual(
      expect.arrayContaining([
        { name: 'HOME', value: '/home/user' },
        { name: 'GX_RUN_TOKEN', value: 'gxr_secret_token' },
        { name: 'GX_WORKDIR', value: '/home/user/work' },
      ]),
    );
  });

  it('mounts the organization’s CA certificates when there are some', () => {
    const { spec: s } = provider({ caConfigMap: 'org-ca' }).pod(spec());
    expect(s.volumes).toEqual([{ name: 'ca', configMap: { name: 'org-ca' } }]);
    expect(s.containers[0]!.volumeMounts).toEqual([
      { name: 'ca', mountPath: '/etc/gx-ca', readOnly: true },
    ]);
  });

  it('labels a slice sandbox with its slice', () => {
    const pod = provider().pod(spec({ job: 'slice', slot: SLICE }));
    expect(pod.metadata.labels).toMatchObject({
      gx_job: 'slice',
      gx_slice: SLICE,
    });
  });

  it('keeps Kubernetes from expanding $(NAME) in a value', () => {
    const pod = provider().pod(spec({ env: { A: 'x$(HOME)$$' } }));
    expect(pod.spec.containers[0]!.env).toContainEqual({
      name: 'A',
      value: 'x$$(HOME)$$$$',
    });
  });

  it('says why the cluster refused, without the pod’s env', async () => {
    answer = () => json(403, { message: 'exceeded quota: gx-sandboxes' });
    const err = await provider()
      .create(spec())
      .catch((e: Error) => e);
    expect((err as Error).message).toBe(
      `OpenShift could not start the sandbox for run ${RUN}: 403: exceeded quota: gx-sandboxes`,
    );
  });
});

describe('isolation', () => {
  it('is a container for a plain pod, and a VM with a Kata runtime class', () => {
    expect(provider().capabilities).toEqual({
      isolation: 'container',
      enforcesEgress: true,
      enforcesLifetime: true,
      pause: 'none',
    });
    const kata = provider({ runtimeClass: 'kata' });
    expect(kata.capabilities.isolation).toBe('vm');
    expect(kata.pod(spec()).spec.runtimeClassName).toBe('kata');
    // Another runtime class says nothing about a VM.
    expect(provider({ runtimeClass: 'crun' }).capabilities.isolation).toBe(
      'container',
    );
  });
});

describe('state and findByTags', () => {
  it.each([
    ['Pending', 'running'],
    ['Running', 'running'],
    ['Succeeded', 'stopped'],
    ['Failed', 'stopped'],
  ])('%s is %s', async (phase, state) => {
    answer = () => json(200, { metadata: { name: NAME }, status: { phase } });
    expect(await provider().state(ID)).toBe(state);
    expect(await provider().findByTags(RUN, 1)).toEqual({
      providerId: ID,
      state,
    });
    expect(calls[0]!.path).toBe(`${PODS}/${NAME}`);
  });

  it('is missing for a pod that is gone', async () => {
    answer = () => json(404, {});
    expect(await provider().state(ID)).toBe('missing');
    expect(await provider().findByTags(RUN, 1)).toBeNull();
  });

  it('never asks about another provider’s id, or one that isn’t a pod name', async () => {
    for (const id of [
      NAME,
      `pod/other/${NAME}`,
      'pod/gx-sandboxes/../secrets/x',
    ])
      expect(await provider().state(id)).toBe('missing');
    expect(calls).toHaveLength(0);
  });

  it('throws when the cluster can’t answer, instead of calling the sandbox gone', async () => {
    answer = () => json(500, { message: 'etcd is down' });
    await expect(provider().state(ID)).rejects.toThrow(/500: etcd is down/);
  });
});

describe('destroy', () => {
  it('keeps the log, then deletes the pod', async () => {
    answer = (method) =>
      method === 'GET' ? { status: 200, body: 'line 1\n' } : json(200, {});
    await provider().destroy(ID);
    expect(calls.map((c) => c.method)).toEqual(['GET', 'DELETE']);
    expect(calls[1]!.path).toBe(`${PODS}/${NAME}`);
    expect(readFileSync(join(logDir, `${NAME}.log`), 'utf8')).toBe('line 1\n');
  });

  it('deletes the pod when its log can’t be read', async () => {
    answer = (method) =>
      method === 'GET' ? new Error('timeout') : json(200, {});
    await provider().destroy(ID);
    expect(calls.at(-1)!.method).toBe('DELETE');
  });

  it('is fine with a pod that is gone and with a foreign id, and reports a refusal', async () => {
    answer = () => json(404, {});
    await provider().destroy(ID);
    calls = [];
    await provider().destroy('gx-docker-g1');
    expect(calls).toHaveLength(0);
    answer = () => json(403, { message: 'forbidden' });
    await expect(provider().destroy(ID)).rejects.toThrow(/403: forbidden/);
  });
});

describe('list', () => {
  it('lists the sandbox pods and skips pods without our labels', async () => {
    const pod = (name: string, labels: Record<string, string>) => ({
      metadata: { name, labels },
    });
    answer = () =>
      json(200, {
        items: [
          pod('a', { gx_run_id: RUN, gx_generation: '1', gx_job: 'main' }),
          pod('b', {
            gx_run_id: RUN,
            gx_generation: '2',
            gx_job: 'slice',
            gx_slice: SLICE,
          }),
          pod('c', {}),
        ],
      });
    expect(await provider().list()).toEqual([
      {
        providerId: 'pod/gx-sandboxes/a',
        runId: RUN,
        generation: 1,
        job: 'main',
        sliceId: null,
      },
      {
        providerId: 'pod/gx-sandboxes/b',
        runId: RUN,
        generation: 2,
        job: 'slice',
        sliceId: SLICE,
      },
    ]);
    expect(calls[0]!.path).toBe(`${PODS}?labelSelector=app%3Dgx-sandbox`);
  });

  it('throws on a failure, so the orphan sweep never sees an empty cluster', async () => {
    answer = () => json(401, {});
    await expect(provider().list()).rejects.toThrow(/401/);
  });
});

it('can’t pause', async () => {
  await expect(provider().pause(ID)).rejects.toThrow(PauseNotSupported);
  await expect(provider().resume(ID)).rejects.toThrow(PauseNotSupported);
});

it('refuses to start outside a cluster', () => {
  expect(() => inClusterApi({})).toThrow(/KUBERNETES_SERVICE_HOST/);
});
