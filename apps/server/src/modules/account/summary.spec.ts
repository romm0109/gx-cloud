import { runs, users } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  signUpAndLogIn,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun } from '../../../test/runs.js';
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

const get = (cookie?: string) =>
  app.inject({
    method: 'GET',
    url: '/api/v1/account/summary',
    headers: cookie ? { cookie } : {},
  });

/** Seeds a run with `status` and gives it to `userId`, dropping the seeding user. */
async function giveRun(
  userId: string,
  status: (typeof runs.$inferInsert)['status'],
) {
  const seeded = await seedRun(deps, { status });
  await deps.db.update(runs).set({ userId }).where(eq(runs.id, seeded.run.id));
  await deps.db.delete(users).where(eq(users.id, seeded.user.id));
}

describe('GET /api/v1/account/summary', () => {
  it('needs a session', async () => {
    expect((await get()).statusCode).toBe(401);
  });

  it('is zero for a new account', async () => {
    const u = await signUpAndLogIn(app, deps, { email: 'sum-new@test.dev' });
    const res = await get(u.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ runCount: 0, liveRunCount: 0 });
  });

  it("counts the user's own runs, and the live ones apart", async () => {
    const u = await signUpAndLogIn(app, deps, { email: 'sum-runs@test.dev' });
    await giveRun(u.userId, 'done');
    await giveRun(u.userId, 'cancelled');
    await giveRun(u.userId, 'running');
    // Someone else's run isn't counted.
    await seedRun(deps, { status: 'running' });

    const res = await get(u.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ runCount: 3, liveRunCount: 1 });
  });
});
