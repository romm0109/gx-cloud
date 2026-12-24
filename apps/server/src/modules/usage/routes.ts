import {
  UsageEntriesQuery,
  type HoursBalanceView,
  type HourGrantView,
  type UsageEntriesResponse,
  type UsageEntry,
  type UsageView,
} from '@graph-execution-cloud/contracts';
import { hourGrants, runs, usageDays, users, type Db } from '@graph-execution-cloud/db';
import { CONTACT_EMAIL, toApiId } from '@graph-execution-cloud/shared';
import { and, desc, eq, gte, sql, type SQL } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import type { Deps } from '../../deps.js';
import { requireUser } from '../../lib/auth.js';
import { AppError } from '../../lib/errors.js';
import { z } from 'zod';
import { hoursBalanceView } from './hours.js';
import { limitsFor, limitsView, planOf } from './limits.js';

/** How far back the Usage page's ledger goes. */
export const USAGE_HISTORY_DAYS = 30;

/** How many entries `GET /api/v1/usage` shows before "Show more". */
export const USAGE_LATEST_ENTRIES = 5;

/** A ledger cursor: the last row's `updated_at` (microseconds, ISO UTC) and id. */
const Cursor = z.object({
  at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/),
  id: z.string().uuid(),
});
type Cursor = z.infer<typeof Cursor>;

const invalidCursor = () =>
  new AppError(
    400,
    'invalid_cursor',
    'The cursor is invalid. Start again from the first page.',
  );

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string): Cursor {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw invalidCursor();
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  const parsed = Cursor.safeParse(json);
  if (!parsed.success || Number.isNaN(Date.parse(parsed.data.at)))
    throw invalidCursor();
  return parsed.data;
}

/**
 * Up to `limit` rows of `usage_days` (one per run per UTC day) updated in the last 30 days,
 * newest first (`updated_at desc, id desc`), after `cursor`. Fetches one more row to tell
 * whether there is a next page.
 */
async function ledgerPage(
  db: Db,
  userId: string,
  now: Date,
  { limit, cursor }: { limit: number; cursor?: Cursor },
): Promise<{ entries: UsageEntry[]; next: Cursor | null }> {
  const since = new Date(now.getTime() - USAGE_HISTORY_DAYS * 86_400_000);
  const conditions: SQL[] = [
    eq(usageDays.userId, userId),
    gte(usageDays.updatedAt, since),
  ];
  if (cursor) {
    conditions.push(
      sql`(${usageDays.updatedAt}, ${usageDays.id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`,
    );
  }
  const rows = await db
    .select({
      row: usageDays,
      title: runs.title,
      // Full precision: a JS Date keeps only milliseconds, Postgres keeps microseconds.
      cursorAt: sql<string>`to_char(${usageDays.updatedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(usageDays)
    .leftJoin(runs, eq(runs.id, usageDays.runId))
    .where(and(...conditions))
    .orderBy(desc(usageDays.updatedAt), desc(usageDays.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    entries: page.map(({ row, title }) => ({
      day: row.day,
      runId: row.runId ? toApiId('run', row.runId) : null,
      runTitle: title ?? null,
      ms: row.ms,
      refunded: row.refundedAt !== null,
      reason: row.refundReason ?? null,
    })),
    next:
      rows.length > limit && last
        ? { at: last.cursorAt, id: last.row.id }
        : null,
  };
}

/** A page of the Usage page's ledger (`GET /api/v1/usage/entries`). */
export async function getUsageEntries(
  deps: Pick<Deps, 'db' | 'clock'>,
  userId: string,
  query: { limit: number; cursor?: string },
): Promise<UsageEntriesResponse> {
  const cursor =
    query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  const { entries, next } = await ledgerPage(
    deps.db,
    userId,
    deps.clock.now(),
    { limit: query.limit, cursor },
  );
  return { entries, nextCursor: next ? encodeCursor(next) : null };
}

/** The user's hour grants, newest first. */
async function grantViews(db: Db, userId: string): Promise<HourGrantView[]> {
  const rows = await db
    .select()
    .from(hourGrants)
    .where(eq(hourGrants.userId, userId))
    .orderBy(desc(hourGrants.createdAt), desc(hourGrants.id));
  return rows.map((g) => ({
    id: g.id,
    kind: g.kind,
    hours: Number(g.ms) / 3_600_000,
    reason: g.reason ?? null,
    createdAt: g.createdAt.toISOString(),
  }));
}

/** The Usage page (PRD 7.14): the hour balance, the grants, the plan's limits and the per-day ledger. */
export async function getUsage(
  deps: Pick<Deps, 'db' | 'config' | 'clock'>,
  userId: string,
): Promise<UsageView> {
  const db: Db = deps.db;
  const now = deps.clock.now();
  const [user] = await db
    .select({ plan: users.plan })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const plan = planOf(user?.plan ?? 'free');

  const [hours, grants, ledger] = await Promise.all([
    hoursBalanceView(deps, userId),
    grantViews(db, userId),
    ledgerPage(db, userId, now, { limit: USAGE_LATEST_ENTRIES }),
  ]);

  return {
    hours,
    limits: limitsView(limitsFor(plan)),
    grants,
    entries: ledger.entries,
    hasMoreEntries: ledger.next !== null,
    contactEmail: CONTACT_EMAIL,
  };
}

export const usageRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.get('/usage', async (req, reply): Promise<UsageView> => {
    const user = await requireUser(req, reply);
    return getUsage(deps, user.id);
  });

  app.get('/usage/balance', async (req, reply): Promise<HoursBalanceView> => {
    const user = await requireUser(req, reply);
    return hoursBalanceView(deps, user.id);
  });

  app.get(
    '/usage/entries',
    async (req, reply): Promise<UsageEntriesResponse> => {
      const user = await requireUser(req, reply);
      const query = UsageEntriesQuery.parse(req.query);
      return getUsageEntries(deps, user.id, query);
    },
  );
};
