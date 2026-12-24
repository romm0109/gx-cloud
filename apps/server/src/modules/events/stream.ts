import { ACTIVITY_LIMIT, type ActivityItem } from '@graph-execution-cloud/contracts';
import {
  ENDED_RUN_STATUSES,
  runEvents,
  type Db,
  type Tx,
} from '@graph-execution-cloud/db';
import { fromApiId, toApiId } from '@graph-execution-cloud/shared';
import { and, asc, desc, eq, gt, max } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from '../../deps.js';
import { requireUser } from '../../lib/auth.js';
import { openSse } from '../../lib/sse.js';
import {
  getRunDetail,
  PROGRESS_EVENT,
  runNotFound,
} from '../runs/service.js';
import { RUN_EVENTS_CHANNEL } from './service.js';

/**
 * `GET /api/v1/runs/:runId/stream` (architecture 4.2, 5.4): a `snapshot` of the run, the
 * stored events after the client's last one, then each new event as it's written. Events come
 * from the process's one shared `LISTEN` connection; the database is queried only to send.
 */

export const HEARTBEAT_MS = 15_000;
export const REFRESH_COALESCE_MS = 250;
export const BACKLOG_LIMIT = 500;
/** How long to wait for the shared listener to be up before opening the stream anyway. */
const LISTENER_READY_TIMEOUT_MS = 2_000;

const ENDED = new Set<string>(ENDED_RUN_STATUSES);

type EventRow = typeof runEvents.$inferSelect;
type StreamRequest = FastifyRequest<{
  Params: { runId: string };
  Querystring: { after?: string };
}>;

const toWire = (row: EventRow) => ({
  id: row.id,
  type: row.type,
  taskId: row.taskId ? toApiId('task', row.taskId) : null,
  data: row.data,
  createdAt: row.createdAt.toISOString(),
});

function parseAfter(req: StreamRequest): number | null {
  const header = req.headers['last-event-id'];
  const raw = (Array.isArray(header) ? header[0] : header) ?? req.query.after;
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export async function streamRun(
  deps: Deps,
  req: StreamRequest,
  reply: FastifyReply,
): Promise<void> {
  const user = await requireUser(req, reply);
  const apiId = req.params.runId;
  let runId: string;
  try {
    runId = fromApiId('run', apiId);
  } catch {
    throw runNotFound(apiId);
  }
  const after = parseAfter(req);

  // Subscribe before reading anything, buffering until the snapshot and backlog are sent, so
  // nothing written in between is lost.
  let buffering = true;
  const buffered: Array<number | null> = [];
  const unsubscribe = deps.listener.on(
    RUN_EVENTS_CHANNEL,
    (payload: { runId?: string; eventId?: unknown }) => {
      if (!payload || payload.runId !== runId) return;
      const eventId =
        typeof payload.eventId === 'number' ? payload.eventId : null;
      if (buffering) buffered.push(eventId);
      else enqueue(eventId);
    },
  );

  let snapshotId: number;
  let detail: Awaited<ReturnType<typeof getRunDetail>>;
  try {
    await Promise.race([
      deps.listener.ready(),
      new Promise((resolve) =>
        setTimeout(resolve, LISTENER_READY_TIMEOUT_MS).unref(),
      ),
    ]);
    // The newest id first: the detail read after it holds at least every event up to it.
    const [row] = await deps.db
      .select({ id: max(runEvents.id) })
      .from(runEvents)
      .where(eq(runEvents.runId, runId));
    snapshotId = Number(row?.id ?? 0);
    detail = await getRunDetail(deps, user.id, apiId);
  } catch (err) {
    unsubscribe();
    throw err;
  }

  const sse = openSse(reply);
  let lastSentId = snapshotId;
  let refreshTimer: NodeJS.Timeout | null = null;
  let lastRefreshAt = 0;
  let chain: Promise<void> = Promise.resolve();

  const heartbeat = setInterval(() => sse.comment('ping'), HEARTBEAT_MS);
  sse.onClose(() => {
    unsubscribe();
    clearInterval(heartbeat);
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = null;
  });

  const end = (status: string) => {
    sse.send('end', { status });
    sse.close();
  };

  /** Sends a stored event; ends the stream when it's the run ending. */
  const sendEvent = (row: EventRow) => {
    if (sse.closed) return;
    sse.send('run_event', toWire(row), row.id);
    lastSentId = Math.max(lastSentId, row.id);
    const to = (row.data as { to?: unknown })?.to;
    if (row.type === 'run.status' && typeof to === 'string' && ENDED.has(to))
      end(to);
  };

  const sendRefresh = () => {
    refreshTimer = null;
    if (sse.closed) return;
    lastRefreshAt = Date.now();
    sse.send('refresh', {});
  };

  const handle = async (eventId: number | null) => {
    if (sse.closed) return;
    if (eventId === null) {
      if (refreshTimer) return;
      const wait = lastRefreshAt + REFRESH_COALESCE_MS - Date.now();
      if (wait <= 0) sendRefresh();
      else refreshTimer = setTimeout(sendRefresh, wait);
      return;
    }
    if (eventId <= lastSentId) return;
    const [row] = await deps.db
      .select()
      .from(runEvents)
      .where(and(eq(runEvents.id, eventId), eq(runEvents.runId, runId)))
      .limit(1);
    if (row && row.id > lastSentId) sendEvent(row);
  };

  const enqueue = (eventId: number | null) => {
    chain = chain
      .then(() => handle(eventId))
      .catch((err) => {
        req.log.warn({ err, runId }, 'run stream: sending an event failed');
      });
  };

  sse.send('snapshot', { run: detail }, snapshotId);

  try {
    if (after !== null && after < snapshotId) {
      const rows = await deps.db
        .select()
        .from(runEvents)
        .where(and(eq(runEvents.runId, runId), gt(runEvents.id, after)))
        .orderBy(asc(runEvents.id))
        .limit(BACKLOG_LIMIT);
      // The snapshot already shows the current state; don't end the stream on an old event.
      for (const row of rows) {
        if (row.id > snapshotId) break;
        sse.send('run_event', toWire(row), row.id);
      }
    }
  } catch (err) {
    req.log.warn({ err, runId }, 'run stream: sending the backlog failed');
  }

  if (ENDED.has(detail.status)) {
    end(detail.status);
    return;
  }

  buffering = false;
  for (const eventId of buffered.splice(0)) enqueue(eventId);
}

/** The run's latest Activity lines, oldest first. */
export async function activityView(
  db: Db | Tx,
  runId: string,
): Promise<ActivityItem[]> {
  const rows = await db
    .select({ data: runEvents.data, at: runEvents.createdAt })
    .from(runEvents)
    .where(and(eq(runEvents.runId, runId), eq(runEvents.type, PROGRESS_EVENT)))
    .orderBy(desc(runEvents.id))
    .limit(ACTIVITY_LIMIT);
  return rows
    .reverse()
    .map((r) => ({
      at: r.at.toISOString(),
      message: String((r.data as { message?: unknown }).message ?? ''),
    }))
    .filter((r) => r.message);
}
