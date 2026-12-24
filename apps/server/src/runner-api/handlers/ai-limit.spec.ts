import { CommandsResponse, RunnerConfig } from '@graph-execution-cloud/contracts';
import { runs } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { buildApp } from '../../app.js';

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

let seq = 0;
const call = (token: string, method: 'GET' | 'POST', url: string, payload?: object) =>
  app.inject({
    method,
    url: `/runner/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });

async function booted() {
  const seeded = await seedRun(deps);
  const { token } = await seedSandbox(deps, seeded.run.id);
  expect((await call(token, 'POST', '/hello', { generation: 1 })).statusCode).toBe(200);
  return { runId: seeded.run.id, token };
}

async function send(token: string, events: unknown[]) {
  const res = await call(token, 'POST', '/events', { seq: ++seq, events });
  expect(res.statusCode, res.body).toBe(200);
}

const resetOf = async (runId: string) =>
  (await deps.db.select({ at: runs.aiResetsAt }).from(runs).where(eq(runs.id, runId)))[0]!
    .at;

const inMs = (ms: number) => new Date(TEST_START_TIME.getTime() + ms);

describe('ai_limit', () => {
  it('stores the reset time; the latest one wins', async () => {
    const { runId, token } = await booted();
    await send(token, [{ type: 'ai_limit', status: 429, resetsAt: inMs(3_600_000).toISOString() }]);
    expect(await resetOf(runId)).toEqual(inMs(3_600_000));
    // An earlier (but still future) reset from a later answer replaces it.
    await send(token, [{ type: 'ai_limit', status: 529, resetsAt: inMs(60_000).toISOString() }]);
    expect(await resetOf(runId)).toEqual(inMs(60_000));
  });

  it('stores a reset in the past as now', async () => {
    const { runId, token } = await booted();
    await send(token, [{ type: 'ai_limit', status: 429, resetsAt: inMs(-60_000).toISOString() }]);
    expect(await resetOf(runId)).toEqual(TEST_START_TIME);
  });

  it('stores nothing without resetsAt', async () => {
    const { runId, token } = await booted();
    await send(token, [{ type: 'ai_limit', status: 503 }]);
    expect(await resetOf(runId)).toBeNull();
  });

  it('sends the reset down in the config and the commands poll, with the server clock', async () => {
    const { runId, token } = await booted();
    const empty = CommandsResponse.parse((await call(token, 'GET', '/commands?wait=0')).json());
    expect(empty).toEqual({ commands: [], aiResetsAt: null, now: TEST_START_TIME.toISOString() });

    await send(token, [{ type: 'ai_limit', status: 429, resetsAt: inMs(120_000).toISOString() }]);
    const polled = CommandsResponse.parse((await call(token, 'GET', '/commands?wait=0')).json());
    expect(polled.aiResetsAt).toBe(inMs(120_000).toISOString());

    const config = RunnerConfig.parse((await call(token, 'POST', '/hello', { generation: 1 })).json());
    expect(config.aiResetsAt).toBe(inMs(120_000).toISOString());
    expect(await resetOf(runId)).toEqual(inMs(120_000));
  });
});
