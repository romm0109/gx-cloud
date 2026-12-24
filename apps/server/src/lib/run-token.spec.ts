import { runs, sandboxes, withTx } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { createTestDeps, type TestDeps } from '../../test/helpers.js';
import { seedRun, seedSandbox } from '../../test/runs.js';
import { endRun } from '../modules/runs/service.js';
import { hashToken, newRunToken } from '../modules/sandboxes/service.js';
import { resolveRunToken } from './auth.js';

let deps: TestDeps;
beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});

describe('run tokens', () => {
  it('newRunToken and hashToken', () => {
    const t = newRunToken();
    expect(t).toMatch(/^gxr_[A-Za-z0-9_-]{43}$/);
    expect(newRunToken()).not.toBe(t);
    expect(hashToken(t)).toHaveLength(32);
    expect(hashToken(t).equals(hashToken(t))).toBe(true);
  });

  it('resolveRunToken finds the newest active sandbox only', async () => {
    const { run } = await seedRun(deps);
    const g1 = await seedSandbox(deps, run.id, { generation: 1 });
    expect((await resolveRunToken(deps.db, g1.token))?.sandbox.id).toBe(
      g1.sandbox.id,
    );
    expect(await resolveRunToken(deps.db, 'gxr_unknown')).toBeNull();
    expect(await resolveRunToken(deps.db, 'not-a-run-token')).toBeNull();

    const g2 = await seedSandbox(deps, run.id, { generation: 2 });
    expect(await resolveRunToken(deps.db, g1.token)).toBeNull();
    const ok = await resolveRunToken(deps.db, g2.token);
    expect(ok?.run.id).toBe(run.id);

    await deps.db
      .update(sandboxes)
      .set({ status: 'lost' })
      .where(eq(sandboxes.id, g2.sandbox.id));
    expect(await resolveRunToken(deps.db, g2.token)).toBeNull();
    await deps.db
      .update(sandboxes)
      .set({ status: 'running' })
      .where(eq(sandboxes.id, g2.sandbox.id));
    expect(await resolveRunToken(deps.db, g2.token)).not.toBeNull();

    // `done` is only reachable from `opening_prs`.
    await deps.db
      .update(runs)
      .set({ status: 'opening_prs' })
      .where(eq(runs.id, run.id));
    await withTx(deps.db, (tx) =>
      endRun(tx, deps, run.id, {
        status: 'done',
        endReason: null,
        endDetail: null,
      }),
    );
    expect(await resolveRunToken(deps.db, g2.token)).toBeNull();
  });
});
