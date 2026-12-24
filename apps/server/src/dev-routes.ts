import { runs, sandboxes, slices, users } from '@graph-execution-cloud/db';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Deps } from './deps.js';
import { AppError } from './lib/errors.js';
import { isAdvanceable } from './lib/clock.js';
import { watchdog } from './modules/deadlines/watchdog.js';
import { parse } from './lib/validate.js';
import { PLANS } from './modules/usage/limits.js';
import { queueGrant } from './modules/sandboxes/admission.js';

/**
 * Dev-only routes (`apps/server/src/dev.ts` turns them on; never in production):
 * - `POST /_gx/clock/advance {ms}` moves `deps.clock` forward, so deadlines, expiries and the
 *   7-day resume window can be tried without waiting;
 * - `POST /_gx/kill-run {runId}` destroys every sandbox of the run, marks them `destroyed` and
 *   deletes the run's pending jobs, so the watchdog's `no_worker` check can be tried;
 * - `POST /_gx/kill-sandbox {runId, job, sliceSeq?}` kills one sandbox's runner (SIGKILL) and
 *   records nothing, as a crash would: the watchdog finds it;
 * - `POST /_gx/hang-sandbox {runId, job, sliceSeq?}` stops it (SIGSTOP): alive but silent, which
 *   the server doesn't know about (unlike the provider's `pause`);
 * - `GET /_gx/clock` answers `deps.clock`'s now (the e2e suite carries it over a restart);
 * - `POST /_gx/plan {email, plan}` puts the account on a plan, e.g. `internal` (never refused for hours)
 *   so a clock moved by days doesn't run a working run out of hours;
 * - `POST /_gx/watchdog` runs one watchdog round now (deadlines, sandboxes, steps, due publish
 *   retries), as the crontab does every minute, so a moved clock takes effect without waiting.
 */
export const devRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.post('/_gx/clock/advance', async (req) => {
    const { ms } = parse(z.object({ ms: z.number().int().positive() }), req.body);
    if (!isAdvanceable(deps.clock))
      throw new AppError(409, 'clock_fixed', "This server's clock can't be advanced.");
    deps.clock.advance(ms);
    return { now: deps.clock.now().toISOString() };
  });

  app.get('/_gx/clock', async () => ({ now: deps.clock.now().toISOString() }));

  app.post('/_gx/watchdog', async () => {
    await watchdog(deps);
    return { ok: true };
  });

  const SandboxTarget = z.object({
    runId: z.string(),
    job: z.enum(['main', 'slice', 'demo']),
    sliceSeq: z.number().int().min(1).optional(),
  });

  /** The newest live sandbox row of that job (and slice), signalled with `signal`. */
  const signalSandbox = async (body: unknown, signal: 'SIGKILL' | 'SIGSTOP') => {
    const { runId, job, sliceSeq } = parse(SandboxTarget, body);
    if (!deps.sandboxes.signalRunner)
      throw new AppError(409, 'not_supported', "This sandbox provider can't signal a runner.");
    const id = runId.startsWith('run_') ? runId.slice(4) : runId;
    let sliceId: string | undefined;
    if (sliceSeq !== undefined) {
      const [slice] = await deps.db
        .select({ id: slices.id })
        .from(slices)
        .where(and(eq(slices.runId, id), eq(slices.seq, sliceSeq)))
        .limit(1);
      if (!slice) throw new AppError(404, 'not_found', 'No such slice.');
      sliceId = slice.id;
    }
    const [row] = await deps.db
      .select()
      .from(sandboxes)
      .where(
        and(
          eq(sandboxes.runId, id),
          eq(sandboxes.job, job),
          inArray(sandboxes.status, ['creating', 'running', 'paused']),
          ...(sliceId ? [eq(sandboxes.sliceId, sliceId)] : []),
        ),
      )
      .orderBy(desc(sandboxes.createdAt), desc(sandboxes.generation))
      .limit(1);
    if (!row?.providerSandboxId)
      throw new AppError(404, 'not_found', 'No live sandbox for that job.');
    const signalled = await deps.sandboxes.signalRunner(row.providerSandboxId, signal);
    if (!signalled)
      throw new AppError(409, 'not_running', "That sandbox's runner isn't running.");
    return { sandboxId: row.id, providerSandboxId: row.providerSandboxId, generation: row.generation };
  };

  app.post('/_gx/kill-sandbox', (req) => signalSandbox(req.body, 'SIGKILL'));
  app.post('/_gx/hang-sandbox', (req) => signalSandbox(req.body, 'SIGSTOP'));

  app.post('/_gx/plan', async (req) => {
    const { email, plan } = parse(
      z.object({ email: z.string().min(1), plan: z.enum(PLANS) }),
      req.body,
    );
    const [user] = await deps.db
      .update(users)
      .set({ plan })
      .where(eq(users.email, email))
      .returning({ id: users.id });
    if (!user) throw new AppError(404, 'not_found', 'No such account.');
    return { ok: true };
  });

  app.post('/_gx/kill-run', async (req) => {
    const { runId } = parse(z.object({ runId: z.string() }), req.body);
    const id = runId.startsWith('run_') ? runId.slice(4) : runId;
    const [run] = await deps.db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, id))
      .limit(1);
    if (!run) throw new AppError(404, 'not_found', 'No such run.');
    const rows = await deps.db
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.runId, run.id));
    for (const row of rows) {
      if (row.providerSandboxId)
        await deps.sandboxes.destroy(row.providerSandboxId).catch(() => {});
    }
    await deps.db
      .update(sandboxes)
      .set({ status: 'destroyed', destroyedAt: deps.clock.now() })
      .where(eq(sandboxes.runId, run.id));
    await queueGrant(deps.db, deps);
    await deps.db.execute(
      sql`delete from graphile_worker._private_jobs where payload->>'runId' = ${run.id} and locked_at is null`,
    );
    return { ok: true };
  });
};
