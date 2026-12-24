import {
  notifications as notificationsTable,
  runs,
  slices,
  tasks,
  users,
} from '@graph-execution-cloud/db';
import { expect } from '@playwright/test';
import { asc, eq } from 'drizzle-orm';
import type { Stack } from './stack.js';

/** What these helpers need from a stack (the fake or the real tier's). */
type DbStack = Pick<Stack, 'db'>;

/** `run_<uuid>` (the API's id) or the uuid → the uuid. */
export const runUuid = (runId: string) => (runId.startsWith('run_') ? runId.slice(4) : runId);

export async function runRow(stack: DbStack, runId: string) {
  const [row] = await stack.db.select().from(runs).where(eq(runs.id, runUuid(runId)));
  if (!row) throw new Error(`No run ${runId}`);
  return row;
}

export function taskRows(stack: DbStack, runId: string) {
  return stack.db.select().from(tasks).where(eq(tasks.runId, runUuid(runId))).orderBy(asc(tasks.seq));
}

export function sliceRows(stack: DbStack, runId: string) {
  return stack.db.select().from(slices).where(eq(slices.runId, runUuid(runId))).orderBy(asc(slices.seq));
}

/** Whether the run's working hours were refunded (`runs.hours_refunded_at`, what the API's `refunded` reads). */
export async function usageRefunded(stack: DbStack, runId: string): Promise<boolean> {
  return (await runRow(stack, runId)).hoursRefundedAt !== null;
}

/** The user's notifications, oldest first. */
export function notifications(stack: DbStack, userId: string) {
  return stack.db
    .select()
    .from(notificationsTable)
    .where(eq(notificationsTable.userId, userId))
    .orderBy(asc(notificationsTable.createdAt));
}

/** The user's id, by email. */
export async function userIdOf(stack: DbStack, email: string): Promise<string> {
  const [row] = await stack.db.select({ id: users.id }).from(users).where(eq(users.email, email));
  if (!row) throw new Error(`No user ${email}`);
  return row.id;
}

export interface RunEnd {
  status: (typeof runs.$inferSelect)['status'];
  endReason: string | null;
  refunded: boolean;
}

/** Waits until the run's row has ended as expected (`status`, `end_reason`, refund). */
export async function expectRunEnd(
  stack: DbStack,
  runId: string,
  end: RunEnd,
  opts: { timeout?: number } = {},
): Promise<void> {
  await expect
    .poll(
      async () => {
        const row = await runRow(stack, runId);
        return { status: row.status, endReason: row.endReason, refunded: row.hoursRefundedAt !== null };
      },
      { message: `how run ${runId} ended`, timeout: opts.timeout ?? 3 * 60_000 },
    )
    .toEqual(end);
}
