import { RunnerConfig } from '@graph-execution-cloud/contracts';
import { runs } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../test/helpers.js';
import { seedFullRun } from '../../test/purge-fixtures.js';
import { seedRun, seedSandbox } from '../../test/runs.js';
import { buildApp } from '../app.js';
import {
  DOWNLOAD_WINDOW_MS,
  OPEN_DEADLINE_MS,
  toolchainKey,
} from '../egress/downloads.js';
import { mayConnect } from '../egress/proxy.js';
import {
  deleteCheckpointJob,
  deleteEndedCheckpoints,
} from '../modules/maintenance/checkpoints.js';

let deps: TestDeps;
let app: FastifyInstance;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await deps?.close();
});
beforeEach(() => deps.clock.set(TEST_START_TIME));

const call = (token: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({
    method,
    url: `/runner/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

const runOf = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;

async function booted() {
  const seeded = await seedRun(deps);
  const { sandbox, token } = await seedSandbox(deps, seeded.run.id, { status: 'running' });
  return { ...seeded, sandbox, token };
}

const later = (ms: number) =>
  deps.clock.set(new Date(deps.clock.now().getTime() + ms));

const GITHUB = { host: 'github.com', port: 443 };

describe('the download window', () => {
  it('is shut until the runner opens it, then lets the sandbox reach only the download hosts', async () => {
    const { sandbox, token } = await booted();
    expect(await mayConnect(deps, sandbox.id, GITHUB, [])).toBe(false);
    expect((await call(token, 'POST', '/downloads/open', {})).statusCode).toBe(200);
    expect(await mayConnect(deps, sandbox.id, GITHUB, [])).toBe(true);
    expect(
      await mayConnect(deps, sandbox.id, { host: 'evil.example.com', port: 443 }, []),
    ).toBe(false);
    expect(await mayConnect(deps, sandbox.id, { host: 'github.com', port: 22 }, [])).toBe(false);
  });

  it('closes for good: the sandbox can’t open it again, and the close holds at once', async () => {
    const { sandbox, token } = await booted();
    await call(token, 'POST', '/downloads/open', {});
    expect((await call(token, 'POST', '/downloads/close', { saved: false })).statusCode).toBe(200);
    expect(await mayConnect(deps, sandbox.id, GITHUB, [])).toBe(false);
    const again = await call(token, 'POST', '/downloads/open', {});
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('downloads_closed');
  });

  it('can’t open after the runner closed it without opening it (every version was in the image)', async () => {
    const { token } = await booted();
    await call(token, 'POST', '/downloads/close', { saved: false });
    expect((await call(token, 'POST', '/downloads/open', {})).statusCode).toBe(409);
  });

  it('opens only once', async () => {
    const { token } = await booted();
    expect((await call(token, 'POST', '/downloads/open', {})).statusCode).toBe(200);
    expect((await call(token, 'POST', '/downloads/open', {})).statusCode).toBe(409);
  });

  it('shuts by itself when the runner never closes it', async () => {
    const { sandbox, token } = await booted();
    await call(token, 'POST', '/downloads/open', {});
    later(DOWNLOAD_WINDOW_MS);
    expect(await mayConnect(deps, sandbox.id, GITHUB, [])).toBe(false);
  });

  it('can’t open in a sandbox that started too long ago', async () => {
    const { token } = await booted();
    later(OPEN_DEADLINE_MS);
    expect((await call(token, 'POST', '/downloads/open', {})).statusCode).toBe(409);
  });

  it('is the sandbox’s own: another sandbox of the run keeps its shut', async () => {
    const { run, token } = await booted();
    const other = await seedSandbox(deps, run.id, { status: 'running', job: 'demo', generation: 1 });
    await call(token, 'POST', '/downloads/open', {});
    expect(await mayConnect(deps, other.sandbox.id, GITHUB, [])).toBe(false);
  });
});

describe('the run’s downloaded versions', () => {
  it('are uploaded only while the window is open, under the run’s own key', async () => {
    const { run, token } = await booted();
    expect((await call(token, 'POST', '/uploads', { kind: 'toolchain' })).statusCode).toBe(409);
    await call(token, 'POST', '/downloads/open', {});
    const res = await call(token, 'POST', '/uploads', { kind: 'toolchain' });
    expect(res.statusCode).toBe(200);
    expect(res.json().key).toBe(`runs/${run.id}/toolchain.tar.gz`);
    await call(token, 'POST', '/downloads/close', { saved: true });
    expect((await call(token, 'POST', '/uploads', { kind: 'toolchain' })).statusCode).toBe(409);
    expect((await runOf(run.id)).toolchainRef).toBe(toolchainKey(run.id));
  });

  it('are recorded only by the close that ends an open window', async () => {
    const { run, token } = await booted();
    await call(token, 'POST', '/downloads/close', { saved: true });
    expect((await runOf(run.id)).toolchainRef).toBeNull();
  });

  it('go to the run’s later sandboxes, and to no other run’s', async () => {
    const a = await booted();
    const b = await booted();
    await call(a.token, 'POST', '/downloads/open', {});
    await call(a.token, 'POST', '/downloads/close', { saved: true });
    await deps.store.put(toolchainKey(a.run.id), Buffer.from('tar'));

    const next = await seedSandbox(deps, a.run.id, { status: 'running', job: 'demo' });
    const configA = RunnerConfig.parse((await call(next.token, 'GET', '/config')).json());
    expect(new URL(configA.toolchainUrl!).pathname).toContain(`runs/${a.run.id}/toolchain.tar.gz`);
    const configB = RunnerConfig.parse((await call(b.token, 'GET', '/config')).json());
    expect(configB.toolchainUrl).toBeNull();
  });

  it('are deleted when the run ends, a cancelled run’s too', async () => {
    for (const status of ['done', 'cancelled'] as const) {
      const r = await seedFullRun(deps, { status, endedAt: deps.clock.now() });
      const key = toolchainKey(r.run.id);
      await deps.store.put(key, Buffer.from('tar'));
      await deps.db.update(runs).set({ toolchainRef: key }).where(eq(runs.id, r.run.id));
      await deleteCheckpointJob({ runId: r.run.id }, deps);
      expect(await deps.store.get(key)).toBeNull();
      expect((await runOf(r.run.id)).toolchainRef).toBeNull();
    }
  });

  it('of an ended run the job missed are swept up; a running run keeps its', async () => {
    const ended = await seedFullRun(deps, { status: 'cancelled', endedAt: deps.clock.now() });
    const running = await booted();
    for (const id of [ended.run.id, running.run.id]) {
      await deps.store.put(toolchainKey(id), Buffer.from('tar'));
      await deps.db.update(runs).set({ toolchainRef: toolchainKey(id) }).where(eq(runs.id, id));
    }
    await deleteEndedCheckpoints(deps);
    expect(await deps.store.get(toolchainKey(ended.run.id))).toBeNull();
    expect(await deps.store.get(toolchainKey(running.run.id))).not.toBeNull();
    expect((await runOf(running.run.id)).toolchainRef).toBe(toolchainKey(running.run.id));
  });
});

