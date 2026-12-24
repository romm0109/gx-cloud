import { randomUUID } from 'node:crypto';
import {
  questions,
  runnerCommands,
  runs,
  sandboxes,
  slices,
} from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox, withTx } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import { SANDBOX_CAPABILITIES } from '../../providers/sandbox/index.js';
import { expiry } from '../deadlines/expiry.js';
import { reminders } from '../deadlines/reminders.js';
import { checkLifetime, checkSandboxes } from '../deadlines/watchdog.js';
import { answerQuestions } from '../questions/service.js';
import { pauseSandbox, resumeSandbox } from '../sandboxes/pause-jobs.js';
import { recoverRun } from '../sandboxes/recovery.js';
import { replaceSandbox } from '../sandboxes/slice-recovery.js';

/**
 * Lock order: run → sandbox → questions. An answer or a cancel holds the run and then needs its
 * sandbox (a command's foreign key), so whatever holds a sandbox while it waits for the run
 * deadlocks with it, and the user gets a 500. Each case is interleaved by hand: one transaction
 * holds a lock, and the next step comes once the other one waits for it.
 */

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
beforeEach(() => {
  deps.clock.set(TEST_START_TIME);
  deps.fakes.sandboxes.capabilities = SANDBOX_CAPABILITIES.memory;
});

// The watchdog looks at every active run: none is left for the next case.
afterEach(() => deps.db.update(runs).set({ status: 'done' }));

/** A running run with a live main sandbox and a live slice sandbox. */
async function building() {
  const { run, user } = await seedRun(deps, { status: 'running' });
  const [slice] = await deps.db
    .insert(slices)
    .values({ runId: run.id, seq: 1, title: 'One', summary: 'One.', state: 'running' })
    .returning();
  const main = await seedSandbox(deps, run.id, { status: 'running' });
  const box = await seedSandbox(deps, run.id, {
    job: 'slice',
    sliceId: slice!.id,
    status: 'running',
  });
  return { run, user, main, box };
}
type Building = Awaited<ReturnType<typeof building>>;

/** An open question of the slice sandbox, for one hour. */
async function ask(b: Building): Promise<string> {
  const id = randomUUID();
  await deps.db.insert(questions).values({
    id,
    runId: b.run.id,
    sandboxId: b.box.sandbox.id,
    kind: 'clarify',
    prompt: 'Which one?',
    reason: 'The spec names two.',
    options: [
      { id: 'a', label: 'A', detail: '', recommended: true },
      { id: 'b', label: 'B', detail: '', recommended: false },
    ],
    recommendationReason: 'It is simpler.',
    createdAt: TEST_START_TIME,
    expiresAt: new Date(TEST_START_TIME.getTime() + 3600_000),
  });
  return id;
}

/** Waits until `n` connections to this file's database wait for a lock. */
const blocked = (n: number) =>
  vi.waitFor(async () => {
    const { rows } = await deps.pool.query(
      `select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'`,
    );
    expect(rows[0].n).toBe(n);
  });

const sendEvents = (token: string, events: unknown[]) =>
  app.inject({
    method: 'POST',
    url: '/runner/v1/events',
    headers: { authorization: `Bearer ${token}` },
    payload: { seq: 1, events },
  });

const setSandbox = (id: string, set: Partial<typeof sandboxes.$inferInsert>) =>
  deps.db.update(sandboxes).set(set).where(eq(sandboxes.id, id));

describe('lock order run → sandbox', () => {
  /** Prepares the run, then returns what starts the transaction under test. */
  const cases: [string, (b: Building) => Promise<() => Promise<unknown>>][] = [
    [
      'an event batch',
      async (b) => () => sendEvents(b.box.token, [{ type: 'progress', message: 'Coding' }]),
    ],
    [
      'recoverRun',
      async (b) => () =>
        withTx(deps.db, (tx) => recoverRun(tx, deps, b.run.id, 'sandbox_lost')),
    ],
    [
      'replaceSandbox',
      async (b) => () =>
        withTx(deps.db, (tx) => replaceSandbox(tx, deps, b.box.sandbox.id, 'sandbox_lost')),
    ],
    [
      'the watchdog replacing a silent sandbox',
      async (b) => {
        await setSandbox(b.main.sandbox.id, { status: 'destroyed' });
        await setSandbox(b.box.sandbox.id, { lastSeenAt: TEST_START_TIME });
        deps.clock.advance(3600_000);
        return () => checkSandboxes(deps);
      },
    ],
    [
      'the watchdog ending a sandbox at its lifetime',
      async (b) => {
        await setSandbox(b.main.sandbox.id, { status: 'destroyed' });
        deps.clock.advance(72 * 3600_000);
        return () => checkLifetime(deps);
      },
    ],
    ['pausing the main sandbox', async (b) => () => pauseSandbox({ runId: b.run.id }, deps)],
    ['resuming the main sandbox', async (b) => () => resumeSandbox({ runId: b.run.id }, deps)],
    [
      'cold-pausing a slice sandbox',
      async (b) => {
        deps.fakes.sandboxes.capabilities = { ...SANDBOX_CAPABILITIES.memory, pause: 'none' };
        await deps.db.update(runs).set({ status: 'recovering' }).where(eq(runs.id, b.run.id));
        return () =>
          pauseSandbox(
            { runId: b.run.id, sandboxId: b.box.sandbox.id, checkpointSaved: true },
            deps,
          );
      },
    ],
    [
      'resuming a slice sandbox',
      async (b) => {
        await setSandbox(b.box.sandbox.id, { status: 'paused' });
        vi.spyOn(deps.fakes.sandboxes, 'resume').mockResolvedValueOnce(undefined);
        return () => resumeSandbox({ runId: b.run.id, sandboxId: b.box.sandbox.id }, deps);
      },
    ],
    [
      "a question's expiry",
      async (b) => {
        const id = await ask(b);
        deps.clock.advance(3600_000);
        return () => expiry.handle(deps, id, deps.clock.now());
      },
    ],
    [
      "a question's reminder",
      async (b) => {
        const id = await ask(b);
        deps.clock.advance(59 * 60_000);
        return () => reminders.handle(deps, id, deps.clock.now());
      },
    ],
  ];

  it.each(cases)('%s holds no sandbox or question while it waits for the run', async (_name, prepare) => {
    const b = await building();
    const start = await prepare(b);
    let other: Promise<unknown> | undefined;
    await withTx(deps.db, async (tx) => {
      await tx.select().from(runs).where(eq(runs.id, b.run.id)).for('update');
      other = start();
      other.catch(() => {});
      await blocked(1);
      // Refused at once if the waiting one holds one of the rows: that would be the deadlock.
      const free = await tx
        .select({ id: sandboxes.id })
        .from(sandboxes)
        .where(eq(sandboxes.runId, b.run.id))
        .for('update', { noWait: true });
      expect(free).toHaveLength(2);
      await tx
        .select({ id: questions.id })
        .from(questions)
        .where(eq(questions.runId, b.run.id))
        .for('update', { noWait: true });
    }).finally(() => other?.catch(() => {}));
    await other;
  });

  it('an answer and an event batch of the sandbox that asked both succeed', async () => {
    const b = await building();
    const questionId = await ask(b);
    let answered: ReturnType<typeof answerQuestions> | undefined;
    let sent: ReturnType<typeof sendEvents> | undefined;
    await withTx(deps.db, async (tx) => {
      await tx.select().from(questions).where(eq(questions.id, questionId)).for('update');
      // The answer locks the run and waits for its question, then the batch comes in.
      answered = answerQuestions(deps, b.user.id, [{ questionId, optionId: 'a' }], 'web');
      answered.catch(() => {});
      await blocked(1);
      sent = sendEvents(b.box.token, [{ type: 'progress', message: 'Coding' }]);
      await blocked(2);
    });
    expect(await answered).toHaveLength(1);
    expect((await sent!).statusCode).toBe(200);
    const commands = await deps.db
      .select()
      .from(runnerCommands)
      .where(eq(runnerCommands.runId, b.run.id));
    expect(commands).toMatchObject([{ type: 'answers', sandboxId: b.box.sandbox.id }]);
  });
});
