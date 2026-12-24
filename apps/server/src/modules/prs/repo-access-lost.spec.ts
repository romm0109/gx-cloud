import { runs } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { deadlineRun } from '../../../test/deadlines.js';
import { createTestDeps, TEST_START_TIME, type TestDeps } from '../../../test/helpers.js';
import { withTx } from '../../../test/runs.js';
import { markRepoAccessLost } from './repo-access-lost.js';

let deps: TestDeps;

beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});
beforeEach(() => deps.clock.set(TEST_START_TIME));

const runOf = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;

describe('markRepoAccessLost (R4.5)', () => {
  it('blocks the run as repo_access_lost with the repo, keeping an earlier block time', async () => {
    const r = await deadlineRun(deps, 'running');
    await withTx(deps.db, (tx) => markRepoAccessLost(tx, r.run.id, 'acme/a', deps.clock.now()));
    expect(await runOf(r.run.id)).toMatchObject({
      githubBlockedAt: TEST_START_TIME,
      githubHoldReason: 'repo_access_lost',
      githubHoldRepo: 'acme/a',
    });
    deps.clock.advance(60_000);
    await withTx(deps.db, (tx) => markRepoAccessLost(tx, r.run.id, 'acme/b', deps.clock.now()));
    expect(await runOf(r.run.id)).toMatchObject({
      githubBlockedAt: TEST_START_TIME,
      githubHoldReason: 'repo_access_lost',
      githubHoldRepo: 'acme/b',
    });
  });

  it('a run blocked because the connection was revoked keeps github_revoked (reconnecting comes first)', async () => {
    const r = await deadlineRun(deps, 'running');
    await deps.db
      .update(runs)
      .set({ githubBlockedAt: TEST_START_TIME, githubHoldReason: 'github_revoked', githubHoldRepo: null })
      .where(eq(runs.id, r.run.id));
    await withTx(deps.db, (tx) => markRepoAccessLost(tx, r.run.id, 'acme/a', deps.clock.now()));
    expect(await runOf(r.run.id)).toMatchObject({
      githubHoldReason: 'github_revoked',
      githubHoldRepo: null,
    });
  });
});
