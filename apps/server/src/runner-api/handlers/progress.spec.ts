import { toApiId } from '@graph-execution-cloud/shared';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import { getRunDetail } from '../../modules/runs/service.js';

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
async function send(token: string, events: unknown[]) {
  const res = await app.inject({
    method: 'POST',
    url: '/runner/v1/events',
    headers: { authorization: `Bearer ${token}` },
    payload: { seq: ++seq, events },
  });
  expect(res.statusCode, res.body).toBe(200);
}

describe('progress events and the Activity feed', () => {
  it('shows the workspace connecting, then the runner’s lines, oldest first', async () => {
    const seeded = await seedRun(deps);
    const { token } = await seedSandbox(deps, seeded.run.id);
    await app.inject({
      method: 'POST',
      url: '/runner/v1/hello',
      headers: { authorization: `Bearer ${token}` },
      payload: { generation: 1 },
    });
    await send(token, [
      { type: 'progress', message: 'Downloading acme/api' },
      { type: 'progress', message: '  Installing dependencies in acme/api  ' },
    ]);

    const run = await getRunDetail(
      deps,
      seeded.user.id,
      toApiId('run', seeded.run.id),
    );
    expect(run.activity.map((a) => a.message)).toEqual([
      'The workspace is up and connected',
      'Downloading acme/api',
      'Installing dependencies in acme/api',
    ]);
    expect(run.activity.every((a) => !Number.isNaN(Date.parse(a.at)))).toBe(
      true,
    );
  });

  it('skips an empty line', async () => {
    const seeded = await seedRun(deps);
    const { token } = await seedSandbox(deps, seeded.run.id);
    const res = await app.inject({
      method: 'POST',
      url: '/runner/v1/events',
      headers: { authorization: `Bearer ${token}` },
      payload: { seq: ++seq, events: [{ type: 'progress', message: '   ' }] },
    });
    expect(res.statusCode).toBe(200);
  });
});
