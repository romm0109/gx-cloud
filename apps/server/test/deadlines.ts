import { randomUUID } from 'node:crypto';
import {
  escalations,
  questionBlocks,
  questions,
  runs,
  tasks,
} from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { Deps } from '../src/deps.js';
import { seedRun } from './runs.js';
import { seedHours } from './usage.js';

/** Test data for the deadline checkers, written straight into the database. */

const HOUR = 3600_000;

/** A seeded run in `status`, with an hour of working time recorded today. */
export async function deadlineRun(
  deps: Deps,
  status: (typeof runs.$inferInsert)['status'] = 'running',
) {
  const seeded = await seedRun(deps, {
    status,
    accessMode: status === 'signing_in' ? 'subscription' : 'api_key',
  });
  await seedHours(deps, seeded.run, HOUR);
  let seq = 0;
  const addTask = async (over: Partial<typeof tasks.$inferInsert> = {}) => {
    const n = ++seq;
    const [t] = await deps.db
      .insert(tasks)
      .values({
        runId: seeded.run.id,
        seq: n,
        engineTaskId: `t${n}`,
        runRepoId: seeded.runRepo.id,
        title: `Task ${n}`,
        spec: `Spec ${n}`,
        provider: 'anthropic',
        ...over,
      })
      .returning();
    return t!;
  };
  return { ...seeded, addTask };
}

/** An open question created now, expiring after `windowMs` (3 hours by default). */
export async function openQuestionRow(
  deps: Deps,
  runId: string,
  over: Partial<typeof questions.$inferInsert> & {
    windowMs?: number;
    blocks?: string[];
  } = {},
) {
  const { windowMs = 3 * HOUR, blocks = [], ...rest } = over;
  const now = deps.clock.now();
  const [q] = await deps.db
    .insert(questions)
    .values({
      id: randomUUID(),
      runId,
      kind: 'clarify',
      prompt: 'Which cache?',
      reason: 'The spec names two.',
      options: [
        { id: 'redis', label: 'Redis', detail: '', recommended: true },
        { id: 'pg', label: 'Postgres', detail: '', recommended: false },
      ],
      recommendationReason: 'First in the spec.',
      status: 'open',
      createdAt: now,
      expiresAt: new Date(now.getTime() + windowMs),
      ...rest,
    })
    .returning();
  if (blocks.length > 0)
    await deps.db
      .insert(questionBlocks)
      .values(blocks.map((taskId) => ({ questionId: q!.id, taskId })));
  return q!;
}

export async function escalationRow(deps: Deps, runId: string, taskId: string) {
  const [e] = await deps.db
    .insert(escalations)
    .values({
      runId,
      taskId,
      category: 'code',
      reason: 'Stuck',
      status: 'asked_user',
    })
    .returning();
  await deps.db
    .update(tasks)
    .set({ state: 'escalated' })
    .where(eq(tasks.id, taskId));
  return e!;
}
