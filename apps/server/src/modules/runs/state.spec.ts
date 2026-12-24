import { RUN_STATUSES, runs, withTx } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { createTestDeps, type TestDeps } from '../../../test/helpers.js';
import { seedRun } from '../../../test/runs.js';
import { InvalidTransition } from '../../lib/errors.js';
import { moveRun, RUN_TRANSITIONS } from './state.js';

let deps: TestDeps;
beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});

type Status = (typeof RUN_STATUSES)[number];
const ENDED: Status[] = ['done', 'partial', 'failed', 'cancelled'];

const allowed = RUN_STATUSES.flatMap((from) =>
  RUN_TRANSITIONS[from].map((to) => [from, to] as const),
);

function captureLogger() {
  const lines: Record<string, unknown>[] = [];
  return {
    lines,
    logger: { error: (o: Record<string, unknown>) => void lines.push(o) },
  };
}

const statusOf = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;

describe('moveRun', () => {
  it.each(allowed)('allows %s → %s', async (from, to) => {
    const { run } = await seedRun(deps, { status: from });
    const { logger, lines } = captureLogger();
    const now = new Date('2030-01-01T00:00:00Z');
    const res = await withTx(deps.db, (tx) =>
      moveRun(tx, run.id, to, { resumeStatus: null }, { logger, now }),
    );
    expect(res).toEqual({ from });
    const row = await statusOf(run.id);
    expect(row.status).toBe(to);
    expect(row.stepStartedAt).toEqual(now);
    expect(lines).toEqual([]);
  });

  it('refuses a move outside the table: throws and logs exactly one ops_alert', async () => {
    const { run } = await seedRun(deps, { status: 'starting' });
    const { logger, lines } = captureLogger();
    await expect(
      withTx(deps.db, (tx) => moveRun(tx, run.id, 'running', {}, { logger })),
    ).rejects.toBeInstanceOf(InvalidTransition);
    const alerts = lines.filter((l) => l.event === 'ops_alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      check: 'invalid_transition',
      runId: run.id,
    });
    expect((await statusOf(run.id)).status).toBe('starting');
  });

  it('queued only moves on to starting, cancelled or failed, and nothing moves back into it', () => {
    expect(RUN_TRANSITIONS.queued).toEqual(['starting', 'cancelled', 'failed']);
    for (const from of RUN_STATUSES)
      expect(RUN_TRANSITIONS[from]).not.toContain('queued');
  });

  it('ended statuses accept nothing, except cancelled → starting', () => {
    for (const from of ENDED)
      expect(RUN_TRANSITIONS[from]).toEqual(
        from === 'cancelled' ? ['starting'] : [],
      );
  });

  it.each(
    ENDED.flatMap((from) =>
      RUN_STATUSES.filter(
        (to) => !RUN_TRANSITIONS[from].includes(to),
      ).map((to) => [from, to] as const),
    ),
  )('refuses %s → %s', async (from, to) => {
    const { run } = await seedRun(deps, { status: from });
    const { logger } = captureLogger();
    await expect(
      withTx(deps.db, (tx) => moveRun(tx, run.id, to, {}, { logger })),
    ).rejects.toBeInstanceOf(InvalidTransition);
  });
});
