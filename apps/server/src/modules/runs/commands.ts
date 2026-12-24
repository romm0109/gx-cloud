import type {
  RunnerCommandPayload,
  StoredRunnerCommandType,
} from '@graph-execution-cloud/contracts';
import { runnerCommands, sandboxes, type Tx } from '@graph-execution-cloud/db';
import { and, eq, isNull, notInArray } from 'drizzle-orm';
import { pgNotify } from '../../lib/notify-pg.js';
import { runFlowLogger } from '../events/service.js';

/** Wakes the runner's long poll (`GET /runner/v1/commands`). Payload: `{ runId }`. */
export const RUNNER_COMMANDS_CHANNEL = 'runner_commands';

/**
 * Stores a command for the run's runner and notifies `runner_commands` in the same
 * transaction, so the waiting poll wakes on commit. Returns the command id.
 * `sign_in_code` is never a runner command: the code is stored encrypted in `sign_in_codes`
 * (`modules/sign-in/codes.ts`), deleted when the runner takes it, or after 10 minutes.
 */
export async function sendCommand<T extends StoredRunnerCommandType>(
  tx: Tx,
  runId: string,
  type: T,
  payload: RunnerCommandPayload<T>,
  /** The one sandbox the command is for; absent: whichever sandbox of the run polls it. */
  sandboxId?: string,
): Promise<string> {
  if ((type as string) === 'sign_in_code')
    throw new Error('sign_in_code is never stored as a runner command');
  const [row] = await tx
    .insert(runnerCommands)
    .values({ runId, type, payload, ...(sandboxId ? { sandboxId } : {}) })
    .returning({ id: runnerCommands.id });
  await pgNotify(tx, RUNNER_COMMANDS_CHANNEL, { runId });
  // The payload may hold secrets: only its type is logged.
  runFlowLogger()?.info(
    { runId, sandboxId: sandboxId ?? null, type, commandId: row!.id },
    'runner command sent',
  );
  return row!.id;
}

/**
 * Tells each sandbox the run has now to exit (`shutdown`). Each gets its own: one it never takes
 * (it was destroyed first) must not reach a sandbox the run starts later (a resume, GitHub back).
 */
export async function shutDownSandboxes(tx: Tx, runId: string): Promise<void> {
  const live = await tx
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, runId),
        notInArray(sandboxes.status, ['lost', 'destroyed']),
      ),
    );
  for (const s of live) await sendCommand(tx, runId, 'shutdown', {}, s.id);
}

/**
 * The run starts again with new sandboxes, its old ones are gone: what was sent to "whichever
 * sandbox polls" and never acked (a `cancel`, an answer) was for them. A question asked again gets
 * its saved answer from `reaskedByNewSandbox`.
 */
export async function dropOldCommands(
  tx: Tx,
  runId: string,
  now: Date,
): Promise<void> {
  await tx
    .update(runnerCommands)
    .set({ ackedAt: now })
    .where(
      and(
        eq(runnerCommands.runId, runId),
        isNull(runnerCommands.sandboxId),
        isNull(runnerCommands.ackedAt),
      ),
    );
}
