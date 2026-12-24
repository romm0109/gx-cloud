import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runs, slices } from '@graph-execution-cloud/db';
import type { DemoView } from '@graph-execution-cloud/contracts';
import { and, eq } from 'drizzle-orm';
import { createTestDeps, runJobsUntilIdle, type TestDeps } from '../../../test/helpers.js';
import { seedSlicedRun } from '../../../test/sliced-run.js';
import { publishSliceJob } from './slice-publish.js';

/**
 * Each slice's demo in its PRs (run redesign R13): `publish_slice` opens them once the demo is in,
 * with the demo in the first description. The publishing itself is in `slice-publish.spec.ts`.
 */

const DEMO: DemoView = {
  status: 'recorded',
  reason: null,
  detail: null,
  manifestKey: 'runs/x/demo/manifest.json',
  plan: 'Adds an item to the cart and checks out.',
  videos: [{ title: 'Checkout', videoKey: 'runs/x/demo/video-0.mp4', gifKey: null }],
  gifKey: 'runs/x/demo/demo.gif',
  api: [
    {
      title: 'Add to the cart',
      request: {
        method: 'POST',
        url: 'http://localhost:3000/cart',
        headers: { authorization: '***' },
        body: '{"sku": "a"}',
      },
      response: { status: 201, headers: {}, body: '{"items": 1}' },
    },
  ],
  cli: [],
  mocked: ['Stripe: test mode'],
  problems: [],
};

let deps: TestDeps;
let tmp: string;
beforeAll(async () => {
  deps = await createTestDeps();
  tmp = mkdtempSync(join(tmpdir(), 'gx-prs-jobs-'));
});
afterAll(async () => {
  await deps?.close();
  rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
/** The four-slice run (1 and 4 passed, 2 failed, 3 skipped), each bundled slice `pending`. */
async function seedSliced() {
  n++;
  const s = await seedSlicedRun(deps, tmp);
  for (const seq of [1, 2, 4]) await s.sliceBundle(seq);
  return s;
}
/** Publishes every slice, as the worker runs the run's publish queue. */
async function publishAll(s: Awaited<ReturnType<typeof seedSliced>>) {
  await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
  await publishSliceJob({ runId: s.run.id, sliceSeq: 4 }, deps);
  await runJobsUntilIdle(deps, { only: ['publish_slice'] });
}

describe('slice demos on the slice PRs (stacked-slices PRD §7.7)', () => {
  const sliceDemo = (runId: string, seq: number, plan: string): DemoView => ({
    ...DEMO,
    manifestKey: `runs/${runId}/demo/s${seq}/manifest.json`,
    plan,
    videos: [{ title: 'Checkout', videoKey: `runs/${runId}/demo/s${seq}/video-0.mp4`, gifKey: null }],
    gifKey: `runs/${runId}/demo/s${seq}/demo.gif`,
  });
  const setDemo = async (
    runId: string,
    seq: number,
    demo: DemoView | null,
    token: string | null = null,
  ) =>
    deps.db
      .update(slices)
      .set({ demo, demoGifToken: token })
      .where(and(eq(slices.runId, runId), eq(slices.seq, seq)));
  const prOf = (fullName: string, head: string) =>
    deps.fakes.github.pullRequests(fullName).find((p) => p.head === head)!;

  it('each slice PR shows its own demo only; a skipped demo says why; a failed slice shows none', async () => {
    const s = await seedSliced();
    await setDemo(s.run.id, 1, sliceDemo(s.run.id, 1, 'Shows the cart.'), `tok-slice-1-${n}-abcdefghij`);
    await setDemo(s.run.id, 4, {
      ...sliceDemo(s.run.id, 4, 'x'),
      status: 'skipped',
      reason: 'timeout',
      detail: 'Stopped after 3 seconds.',
      manifestKey: null,
      plan: null,
      videos: [],
      gifKey: null,
      api: [],
    });
    // A failed slice has no demo, whatever is stored.
    await setDemo(s.run.id, 2, sliceDemo(s.run.id, 2, 'Shows checkout.'));
    await publishAll(s);

    const p1 = prOf(s.api, s.branch(1)).body;
    const p4 = prOf(s.api, s.branch(4)).body;
    expect(p1).toContain('## Demo');
    expect(p1).toContain('Shows the cart.');
    expect(p1).toContain(`/api/v1/media/demo/tok-slice-1-${n}-abcdefghij.gif`);
    expect(p1).not.toContain('Shows checkout.');
    expect(p1).not.toContain('No demo');
    expect(p4).toContain('No demo: Stopped after 3 seconds.');
    expect(p4).not.toContain('Shows the cart.');
    // A failed slice's draft PR shows no demo either.
    expect(prOf(s.api, s.branch(2)).body).not.toContain('Shows checkout.');
    for (const p of [p1, p4]) expect(p).not.toContain('Shows checkout.');
    const [run] = await deps.db.select().from(runs).where(eq(runs.id, s.run.id));
    expect(run!.status).toBe('partial');
  });

  it('a passed slice’s PR opens Ready with its demo in its first description', async () => {
    const s = await seedSliced();
    await setDemo(s.run.id, 1, sliceDemo(s.run.id, 1, 'Shows the cart.'), `tok-slice-1-${n}-abcdefghij`);
    const created: { head: string; body: string; draft?: boolean }[] = [];
    const create = deps.github.createPullRequest.bind(deps.github);
    const spy = vi
      .spyOn(deps.github, 'createPullRequest')
      .mockImplementation(async (token, input) => {
        created.push({ head: input.head, body: input.body, draft: input.draft });
        return create(token, input);
      });
    try {
      await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    } finally {
      spy.mockRestore();
    }
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ head: s.branch(1), draft: false });
    expect(created[0]!.body).toContain('## Demo');
    expect(created[0]!.body).toContain('Shows the cart.');
  });
});
