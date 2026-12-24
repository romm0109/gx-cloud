import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runs, slices, tasks } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { createTestDeps, runJobsUntilIdle, type TestDeps } from '../../../test/helpers.js';
import { seedSandbox, withTx } from '../../../test/runs.js';
import { git, seedSlicedRun, type SliceDef } from '../../../test/sliced-run.js';
import { publishSliceJob } from '../prs/slice-publish.js';
import { replaceSandbox } from './slice-recovery.js';

/** A slice whose sandbox is lost for good: its merged work is in its checkpoint, and is published. */

let deps: TestDeps;
let tmp: string;
beforeAll(async () => {
  deps = await createTestDeps();
  tmp = mkdtempSync(join(tmpdir(), 'gx-lost-slice-'));
});
afterAll(async () => {
  await deps?.close();
  rmSync(tmp, { recursive: true, force: true });
});

const CHECKOUT: SliceDef = {
  seq: 1,
  title: 'Checkout',
  state: 'running',
  parent: null,
  tasks: [
    { title: 'Add checkout', state: 'merged' },
    { title: 'Add receipts', state: 'running' },
  ],
  files: { 'src/checkout.ts': 'export const checkout = 1;\n' },
};
const CART: SliceDef = {
  seq: 1,
  title: 'Cart',
  state: 'passed',
  parent: null,
  tasks: [{ title: 'Add the cart', state: 'merged' }],
  files: { 'src/cart.ts': 'export const cart = 1;\n' },
};

/** The slice's sandbox is lost once more, after its last replacement; the run's jobs then run. */
async function loseForGood(s: Awaited<ReturnType<typeof seedSlicedRun>>, seq: number) {
  const { sandbox } = await seedSandbox(deps, s.run.id, {
    status: 'running',
    job: 'slice',
    sliceId: s.ids.get(seq)!,
    restarts: deps.config.MAX_RECOVERIES,
  });
  await withTx(deps.db, (tx) => replaceSandbox(tx, deps, sandbox.id, 'sandbox_lost'));
  await runJobsUntilIdle(deps, { only: ['publish_slice'] });
  const [run] = await deps.db.select().from(runs).where(eq(runs.id, s.run.id));
  return { run: run!, prs: deps.fakes.github.pullRequests(s.api) };
}

const changed = async (bare: string, from: string, to: string) =>
  (await git(['--git-dir', bare, 'diff', '--name-only', from, to])).trim().split('\n');

it('a plain run’s merged tasks open as a draft PR and it ends partial, refunded', async () => {
  const s = await seedSlicedRun(deps, tmp, { status: 'running', slices: [CHECKOUT] });
  await s.sliceCheckpoint(1, ['t1']);
  const { run, prs } = await loseForGood(s, 1);
  expect(prs.map((p) => [p.head, p.base, p.draft])).toEqual([[s.branch(1), 'main', true]]);
  expect(prs[0]!.body).toContain('- #1 Add checkout: Done');
  expect(prs[0]!.body).toContain('- #2 Add receipts: Not done');
  expect(await changed(s.bare, s.base, s.branch(1))).toEqual(['src/checkout.ts']);
  expect(run).toMatchObject({ status: 'partial', endKind: 'ours' });
  expect(run.hoursRefundedAt).not.toBeNull();
  expect(run.endDetail).toBe(
    "Task #2 wasn't finished. The build failed because of a problem on our side. The finished work is in a draft PR.",
  );
});

it('a child slice’s draft holds only its own work and stacks on its parent', async () => {
  const s = await seedSlicedRun(deps, tmp, {
    status: 'running',
    slices: [CART, { ...CHECKOUT, seq: 2, parent: 1 }],
  });
  await s.sliceBundle(1);
  await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
  await s.sliceCheckpoint(2, ['t2']);
  const { run, prs } = await loseForGood(s, 2);
  expect(prs.map((p) => [p.head, p.base, p.draft])).toEqual([
    [s.branch(1), 'main', false],
    [s.branch(2), s.branch(1), true],
  ]);
  expect(await changed(s.bare, s.branch(1), s.branch(2))).toEqual(['src/checkout.ts']);
  expect(run.status).toBe('partial');
});

it('nothing merged in the checkpoint: no PR, and the run fails', async () => {
  const s = await seedSlicedRun(deps, tmp, { status: 'running', slices: [CHECKOUT] });
  // The merge was reported after the last checkpoint: its code went with the sandbox.
  await s.sliceCheckpoint(1, []);
  const { run, prs } = await loseForGood(s, 1);
  expect(prs).toEqual([]);
  expect(run).toMatchObject({ status: 'failed', endReason: 'internal_error', endKind: 'ours' });
  const [slice] = await deps.db.select().from(slices).where(eq(slices.runId, s.run.id));
  expect(slice!.state).toBe('failed');
  const states = await deps.db.select({ s: tasks.state }).from(tasks).where(eq(tasks.runId, s.run.id));
  expect(states.map((t) => t.s)).toEqual(['not_done', 'not_done']);
});

it('merged tasks that changed nothing open no PR', async () => {
  const s = await seedSlicedRun(deps, tmp, {
    status: 'running',
    slices: [{ ...CHECKOUT, files: { 'README.md': '# api\n' } }],
  });
  await s.sliceCheckpoint(1, ['t1']);
  const { run, prs } = await loseForGood(s, 1);
  expect(prs).toEqual([]);
  expect(run.status).toBe('partial');
});
