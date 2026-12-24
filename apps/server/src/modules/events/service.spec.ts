import { createTestDeps, type TestDeps } from '../../../test/helpers.js';
import { seedRun, withTx } from '../../../test/runs.js';
import { appendRunEvent, setRunEventLogger } from './service.js';

let deps: TestDeps;

beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  setRunEventLogger(null);
  await deps?.close();
});

describe('appendRunEvent', () => {
  it('writes one `run event` line with the run, the type and the data', async () => {
    const { run } = await seedRun(deps, { status: 'running' });
    const info = vi.fn();
    setRunEventLogger({ info, debug: vi.fn() });
    await withTx(deps.db, (tx) =>
      appendRunEvent(tx, { runId: run.id, type: 'slice.state', data: { sliceSeq: 3, to: 'recovering' } }),
    );
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: run.id,
        taskId: null,
        eventType: 'slice.state',
        data: { sliceSeq: 3, to: 'recovering' },
      }),
      'run event',
    );
  });

  it('writes nothing without a logger', async () => {
    const { run } = await seedRun(deps, { status: 'running' });
    setRunEventLogger(null);
    await expect(
      withTx(deps.db, (tx) => appendRunEvent(tx, { runId: run.id, type: 'x', data: {} })),
    ).resolves.toMatchObject({ eventId: expect.any(Number) });
  });
});
