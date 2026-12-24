import { runEvents, type Tx } from '@graph-execution-cloud/db';
import { sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';

/** Channel the live views listen on. Payloads hold only ids (`pg_notify` allows 8000 bytes). */
export const RUN_EVENTS_CHANNEL = 'run_events';

/**
 * Event types, e.g. `run.created`, `run.status`, `task.state`, `tasks.planned`,
 * `question.opened`, `question.answered`, `decision.made`, `compute.paused`,
 * `compute.resumed`, `compute.warning`, `pr.opened`.
 */
export type RunEventType = string;

export interface RunEventInput {
  runId: string;
  taskId?: string | null;
  type: RunEventType;
  data: Record<string, unknown>;
}

type InfoLogger = Pick<FastifyBaseLogger, 'info' | 'debug'>;

let runEventLogger: InfoLogger | null = null;

/**
 * The logger `appendRunEvent` writes one `run event` line to per event (set once by
 * `createDeps`), so one search for a run's id shows its whole story. `null`: no lines.
 */
export function setRunEventLogger(logger: InfoLogger | null): void {
  runEventLogger = logger;
}

/** The run-flow logger, for code that has no `deps` (e.g. `sendCommand`); null in some tests. */
export function runFlowLogger(): InfoLogger | null {
  return runEventLogger;
}

/** Inserts a `run_events` row and notifies listeners; the notification is delivered on commit. */
export async function appendRunEvent(
  tx: Tx,
  input: RunEventInput,
): Promise<{ eventId: number }> {
  const [row] = await tx
    .insert(runEvents)
    .values({
      runId: input.runId,
      taskId: input.taskId ?? null,
      type: input.type,
      data: input.data,
    })
    .returning({ id: runEvents.id });
  const eventId = row!.id;
  await tx.execute(
    sql`select pg_notify(${RUN_EVENTS_CHANNEL}, ${JSON.stringify({ runId: input.runId, eventId })})`,
  );
  runEventLogger?.info(
    {
      runId: input.runId,
      taskId: input.taskId ?? null,
      eventType: input.type,
      eventId,
      data: input.data,
    },
    'run event',
  );
  return { eventId };
}

/** Notifies listeners that the run changed in a way that isn't stored as an event (activity, change stats). */
export async function notifyRunChanged(tx: Tx, runId: string): Promise<void> {
  await tx.execute(
    sql`select pg_notify(${RUN_EVENTS_CHANNEL}, ${JSON.stringify({ runId, eventId: null })})`,
  );
}
