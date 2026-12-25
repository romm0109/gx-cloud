import { runs, sandboxes, withTx } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import {
  createTestDeps,
  runJobsUntilIdle,
  type TestDeps,
} from '../../../test/helpers.js';
import {
  createSandboxNow,
  SEED_ANTHROPIC_KEY,
  SEED_SECRET_VALUE,
  seedRun,
} from '../../../test/runs.js';
import type { SandboxSpec } from '../../providers/sandbox/index.js';
import { endRun } from '../runs/service.js';
import { destroySandbox, gatewayUrls, sandboxSpec } from './jobs.js';
import { hashToken } from './service.js';

let deps: TestDeps;

beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});
beforeEach(() => {
  deps.fakes.sandboxes.calls.length = 0;
});

const creates = () =>
  deps.fakes.sandboxes.calls.filter((c) => c.method === 'create');
const rowsOf = (runId: string) =>
  deps.db.select().from(sandboxes).where(eq(sandboxes.runId, runId));

describe('create_sandbox', () => {
  it('creates one row and one sandbox, with a run token and our URLs only', async () => {
    const { run, githubToken } = await seedRun(deps);
    const row = await createSandboxNow(deps, run.id);
    expect(row).toMatchObject({
      generation: 1,
      status: 'creating',
      provider: 'local',
    });
    expect(row!.providerSandboxId).toMatch(/^mem-/);
    expect(creates()).toHaveLength(1);

    const spec = creates()[0]!.args[0] as SandboxSpec;
    expect(spec).toMatchObject({
      runId: run.id,
      generation: 1,
      maxLifetimeSeconds: 172800,
      resources: { cpu: 2048, memoryMb: 4096, diskGb: 20 },
    });
    expect(spec.allowOut.sort()).toEqual(['api.test', 'egress.test']);
    const token = spec.env.GX_RUN_TOKEN!;
    expect(token).toMatch(/^gxr_[\w-]{43}$/);
    expect(hashToken(token).equals(row!.runTokenHash)).toBe(true);
    // The agents get their own token: only the gateway's model routes and proxy take it.
    const agentToken = spec.env.GX_AGENT_TOKEN!;
    expect(agentToken).toMatch(/^gxa_[\w-]{43}$/);
    expect(hashToken(agentToken).equals(row!.agentTokenHash!)).toBe(true);
    expect(spec.env).toMatchObject({
      GX_RUN_ID: toApiId('run', run.id),
      GX_GENERATION: '1',
      GX_API_URL: 'http://api.test',
      GX_GIT_URL: 'http://egress.test/git',
      HTTPS_PROXY: `http://gx:${agentToken}@egress.test:8081`,
      ENGINE: 'fake',
      ANTHROPIC_BASE_URL: 'http://egress.test/anthropic',
      ANTHROPIC_API_KEY: agentToken,
      // A plain-HTTP gateway and API are reached directly: the proxy only accepts CONNECT.
      NO_PROXY: 'egress.test,api.test',
      no_proxy: 'egress.test,api.test',
    });
    const all = JSON.stringify(spec);
    expect(all).not.toContain(SEED_ANTHROPIC_KEY);
    expect(all).not.toContain(githubToken);
    expect(all).not.toContain(SEED_SECRET_VALUE);
  });

  it('on Fly: uses the public TLS proxy URL and allows the proxy and object store hosts', async () => {
    const { run } = await seedRun(deps);
    const config = {
      ...deps.config,
      PUBLIC_API_URL: 'https://api.gx.example',
      EGRESS_PUBLIC_URL: 'https://gx-cloud.fly.dev:8443',
      EGRESS_PROXY_PUBLIC_URL: 'https://gx-cloud.fly.dev:8444',
    };
    const spec = sandboxSpec(config, run, 1, 'gxr_tok', [
      'acct.r2.cloudflarestorage.com',
    ]);
    expect(spec.env.HTTPS_PROXY).toBe(
      'https://gx:gxr_tok@gx-cloud.fly.dev:8444',
    );
    expect(spec.env.GX_GIT_URL).toBe('https://gx-cloud.fly.dev:8443/git');
    // An HTTPS gateway goes through the proxy like everything else.
    expect(spec.env.NO_PROXY).toBeUndefined();
    expect(spec.env.no_proxy).toBeUndefined();
    expect(spec.allowOut.sort()).toEqual([
      'acct.r2.cloudflarestorage.com',
      'api.gx.example',
      'gx-cloud.fly.dev',
    ]);
  });

  it('adds the operator’s variables and CA, never over ours, and names them for the agents', async () => {
    const { run } = await seedRun(deps);
    const { env } = sandboxSpec(
      {
        ...deps.config,
        SANDBOX_PROVIDER: 'openshift' as const,
        OPENSHIFT_SANDBOX_CA_CONFIGMAP: 'org-ca',
        AI_MODEL: 'local-model',
        SANDBOX_ENV: {
          npm_config_registry: 'https://npm.corp/',
          GX_RUN_TOKEN: 'mine',
        },
      },
      run,
      1,
      'gxr_tok',
    );
    expect(env).toMatchObject({
      GX_RUN_TOKEN: 'gxr_tok',
      npm_config_registry: 'https://npm.corp/',
      NODE_EXTRA_CA_CERTS: '/etc/gx-ca/ca-bundle.crt',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
    const passed = env.GX_PASS_ENV!.split(',');
    expect(passed).toEqual(
      expect.arrayContaining(['npm_config_registry', 'GIT_SSL_CAINFO']),
    );
    expect(passed).not.toContain('GX_RUN_TOKEN');
  });

  it('on OpenShift: reaches the plain-HTTP internal gateway directly and allows its host', async () => {
    const { run } = await seedRun(deps);
    const config = {
      ...deps.config,
      SANDBOX_PROVIDER: 'openshift' as const,
      PUBLIC_API_URL: 'https://api.gx.example',
      EGRESS_PUBLIC_URL: 'http://gx-gateway.gx.svc:8080',
      EGRESS_PROXY_PUBLIC_URL: 'http://gx-gateway.gx.svc:8081',
    };
    const spec = sandboxSpec(config, run, 1, 'gxr_tok', [
      'gx-test.s3.eu-west-1.amazonaws.com',
      's3.eu-west-1.amazonaws.com',
    ]);
    expect(spec.env.GX_GIT_URL).toBe('http://gx-gateway.gx.svc:8080/git');
    expect(spec.env.HTTPS_PROXY).toBe(
      'http://gx:gxr_tok@gx-gateway.gx.svc:8081',
    );
    expect(spec.env.NO_PROXY).toBe('gx-gateway.gx.svc');
    expect(spec.env.no_proxy).toBe('gx-gateway.gx.svc');
    expect(spec.allowOut.sort()).toEqual([
      'api.gx.example',
      'gx-gateway.gx.svc',
      'gx-test.s3.eu-west-1.amazonaws.com',
      's3.eu-west-1.amazonaws.com',
    ]);
  });

  it('on OpenShift: gives the sandbox the private SANDBOX_API_URL, reached directly', async () => {
    // Sandboxes have no route to the internet, so the public API URL is out of reach.
    const { run } = await seedRun(deps);
    const config = {
      ...deps.config,
      SANDBOX_PROVIDER: 'openshift' as const,
      PUBLIC_API_URL: 'https://api.gx.example',
      SANDBOX_API_URL: 'http://gx-gateway.gx.svc:3000/',
      EGRESS_PUBLIC_URL: 'http://gx-gateway.gx.svc:8080',
      EGRESS_PROXY_PUBLIC_URL: 'http://gx-gateway.gx.svc:8081',
    };
    const spec = sandboxSpec(config, run, 1, 'gxr_tok');
    expect(spec.env.GX_API_URL).toBe('http://gx-gateway.gx.svc:3000');
    expect(spec.env.NO_PROXY).toBe('gx-gateway.gx.svc');
    expect(spec.allowOut).toEqual(['gx-gateway.gx.svc']);
    expect(spec.allowOut).not.toContain('api.gx.example');
  });

  it("stores the provider's log reference with its sandbox id", async () => {
    const fake = deps.fakes.sandboxes;
    const original = fake.create.bind(fake);
    const spy = vi
      .spyOn(fake, 'create')
      .mockImplementationOnce(async (spec) => ({
        ...(await original(spec)),
        logRef: 'sandbox/runner/task-1',
      }));
    try {
      const { run } = await seedRun(deps);
      const row = await createSandboxNow(deps, run.id);
      expect(row!.providerSandboxId).toMatch(/^mem-/);
      expect(row!.logRef).toBe('sandbox/runner/task-1');
    } finally {
      spy.mockRestore();
    }
  });

  it('leaves log_ref null when the provider keeps no log', async () => {
    const { run } = await seedRun(deps);
    const row = await createSandboxNow(deps, run.id);
    expect(row!.logRef).toBeNull();
  });

  it('gives the sandbox the fixed size from the config', async () => {
    const { run } = await seedRun(deps);
    const config = {
      ...deps.config,
      SANDBOX_CPU: 4096,
      SANDBOX_MEMORY_MB: 8192,
      SANDBOX_DISK_GB: 50,
    };
    const spec = sandboxSpec(config, run, 1, 'gxr_tok', []);
    expect(spec.resources).toEqual({ cpu: 4096, memoryMb: 8192, diskGb: 50 });
  });

  it('gives slice sandboxes the slice size, and main and demo sandboxes the base size', async () => {
    const { run } = await seedRun(deps);
    const config = {
      ...deps.config,
      SANDBOX_CPU: 2048,
      SANDBOX_MEMORY_MB: 4096,
      SLICE_SANDBOX_CPU: 4096,
      SLICE_SANDBOX_MEMORY_MB: 16384,
      SANDBOX_DISK_GB: 20,
    };
    const size = (job?: 'main' | 'slice' | 'demo') =>
      sandboxSpec(config, run, 1, 'gxr_tok', [], {
        job,
        sliceId: job ? 's1' : null,
      }).resources;
    expect(size('slice')).toEqual({ cpu: 4096, memoryMb: 16384, diskGb: 20 });
    expect(size()).toEqual({ cpu: 2048, memoryMb: 4096, diskGb: 20 });
    expect(size('main')).toEqual({ cpu: 2048, memoryMb: 4096, diskGb: 20 });
    expect(size('demo')).toEqual({ cpu: 2048, memoryMb: 4096, diskGb: 20 });
  });

  it('with docker sandboxes: points every gateway URL at the host alias, not the container’s localhost', () => {
    const config = {
      ...deps.config,
      SANDBOX_PROVIDER: 'docker' as const,
      DOCKER_HOST_ALIAS: 'host.docker.internal',
      EGRESS_PUBLIC_URL: 'http://localhost:8080/',
      EGRESS_PROXY_PUBLIC_URL: undefined,
      EGRESS_PROXY_PORT: 8081,
    };
    expect(gatewayUrls(config)).toEqual({
      anthropicBaseUrl: 'http://host.docker.internal:8080/anthropic',
      openaiBaseUrl: 'http://host.docker.internal:8080/openai',
      // The runner builds the login relay's tunnel URL from this one.
      gitBaseUrl: 'http://host.docker.internal:8080/git',
      proxyUrl: 'http://host.docker.internal:8081',
      proxyHost: 'host.docker.internal',
    });
    // Other providers keep the URLs as they are.
    expect(
      gatewayUrls({ ...config, SANDBOX_PROVIDER: 'local' }).gitBaseUrl,
    ).toBe('http://localhost:8080/git');
  });

  it('has no Anthropic variables in the main sandbox in subscription mode', async () => {
    const { run } = await seedRun(deps, { accessMode: 'subscription' });
    await createSandboxNow(deps, run.id);
    const spec = creates()[0]!.args[0] as SandboxSpec;
    expect(spec.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(spec.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(spec.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
  });

  it('points slice and demo sandboxes of a Claude subscription run at the relay, with their run token and no login', async () => {
    const { run } = await seedRun(deps, { accessMode: 'subscription' });
    for (const job of ['slice', 'demo'] as const) {
      const spec = sandboxSpec(deps.config, run, 1, 'gxr_slice_tok', [], {
        job,
        sliceId: 'slice-1',
      });
      expect(spec.env.ANTHROPIC_BASE_URL).toBe(
        `${deps.config.EGRESS_PUBLIC_URL.replace(/\/+$/, '')}/anthropic`,
      );
      expect(spec.env.ANTHROPIC_AUTH_TOKEN).toBe('gxr_slice_tok');
      expect(spec.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(JSON.stringify(spec)).not.toContain('fake-claude-login');
    }
    // A Codex subscription run has no relay.
    const codex = await seedRun(deps, {
      accessMode: 'subscription',
      provider: 'codex',
    });
    const spec = sandboxSpec(deps.config, codex.run, 1, 'gxr_tok', [], {
      job: 'slice',
      sliceId: 's',
    });
    expect(spec.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(spec.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
  });

  it("stamps the row's created_at on deps.clock, which the watchdog's hello timeout reads", async () => {
    const { run } = await seedRun(deps);
    const row = await createSandboxNow(deps, run.id);
    // The test clock isn't the database's: a row stamped by `now()` would look hours late or early.
    expect(row!.createdAt.getTime()).toBe(deps.clock.now().getTime());
  });

  it('creates nothing new when run again', async () => {
    const { run } = await seedRun(deps);
    const first = await createSandboxNow(deps, run.id);
    const second = await createSandboxNow(deps, run.id);
    expect(creates()).toHaveLength(1);
    expect(second).toEqual(first);
    expect(await rowsOf(run.id)).toHaveLength(1);
  });

  it('after a crash following create, saves the found sandbox without creating a second', async () => {
    const { run } = await seedRun(deps);
    await createSandboxNow(deps, run.id);
    // Simulate the crash: the provider has the sandbox, the row lost its id.
    await deps.db
      .update(sandboxes)
      .set({ providerSandboxId: null })
      .where(eq(sandboxes.runId, run.id));
    const created = creates()[0]!;
    const row = await createSandboxNow(deps, run.id);
    expect(creates()).toEqual([created]);
    expect(row!.providerSandboxId).toMatch(/^mem-/);
    expect(deps.fakes.sandboxes.sandboxes.has(row!.providerSandboxId!)).toBe(
      true,
    );
  });

  it('creates nothing for an ended run', async () => {
    const { run } = await seedRun(deps);
    await withTx(deps.db, (tx) =>
      endRun(tx, deps, run.id, {
        status: 'cancelled',
        endReason: 'user_cancelled',
        endDetail: null,
      }),
    );
    await createSandboxNow(deps, run.id);
    expect(creates()).toHaveLength(0);
    expect(await rowsOf(run.id)).toHaveLength(0);
  });

  it('runs from the queue with runJobsUntilIdle', async () => {
    const { run } = await seedRun(deps);
    await deps.jobs.add(
      deps.db,
      'create_sandbox',
      { runId: run.id, generation: 1 },
      { jobKey: `create_sandbox:${run.id}:1` },
    );
    await runJobsUntilIdle(deps);
    expect(creates()).toHaveLength(1);
    expect(await rowsOf(run.id)).toHaveLength(1);
  });
});

describe('destroy_sandbox', () => {
  it('destroys the sandbox and marks the row destroyed', async () => {
    const { run } = await seedRun(deps);
    const row = await createSandboxNow(deps, run.id);
    await destroySandbox({ runId: run.id, generation: 1 }, deps);
    expect(deps.fakes.sandboxes.sandboxes.has(row!.providerSandboxId!)).toBe(
      false,
    );
    const [after] = await rowsOf(run.id);
    expect(after).toMatchObject({ status: 'destroyed' });
    expect(after!.destroyedAt).toEqual(deps.clock.now());
    // Again: nothing more happens.
    await destroySandbox({ runId: run.id, generation: 1 }, deps);
    expect(
      deps.fakes.sandboxes.calls.filter((c) => c.method === 'destroy'),
    ).toHaveLength(1);
  });

  it('is queued by endRun and treats a missing sandbox as done', async () => {
    const { run } = await seedRun(deps);
    const row = await createSandboxNow(deps, run.id);
    deps.fakes.sandboxes.lose(row!.providerSandboxId!);
    await withTx(deps.db, (tx) =>
      endRun(tx, deps, run.id, {
        status: 'failed',
        endReason: 'internal_error',
        endDetail: null,
      }),
    );
    await runJobsUntilIdle(deps);
    const [after] = await rowsOf(run.id);
    expect(after!.status).toBe('destroyed');
    const [r] = await deps.db.select().from(runs).where(eq(runs.id, run.id));
    expect(r!.status).toBe('failed');
  });
});
