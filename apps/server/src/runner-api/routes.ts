import {
  CommandsQuery,
  HelloRequest,
  MAX_EVENTS_PER_BATCH,
  RunnerEvent,
  MAX_ENGINE_GRAPH_BYTES,
  RunnerCommand,
  SignInCodeAck,
  DownloadsCloseRequest,
  UploadRequest,
  type CommandsResponse,
  type OkResponse,
  type RunnerConfig,
  type UploadResponse,
} from '@graph-execution-cloud/contracts';
import {
  runnerCommands,
  runRepos,
  runs,
  sandboxes,
  withTx,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, asc, eq, isNull, or, sql } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { requireRunToken, staleSandbox } from '../lib/auth.js';
import { AppError } from '../lib/errors.js';
import { parse } from '../lib/validate.js';
import type { SignInDelivery } from '../modules/sign-in/relay.js';
import { deleteCode, pendingCodes } from '../modules/sign-in/codes.js';
import { needsSignIn } from '../modules/sign-in/stored-login.js';
import { RUNNER_COMMANDS_CHANNEL } from '../modules/runs/commands.js';
import { appendProgress } from '../modules/runs/service.js';
import { notify } from '../modules/notifications/service.js';
import { SIGN_IN_LINK_DUE_MS } from '../modules/deadlines/sign-in.js';
import {
  resumeRecoveredRun,
  SIGN_IN_AGAIN_TEXT,
} from '../modules/sandboxes/recovery.js';
import { scheduleSlices } from '../modules/sandboxes/slice-jobs.js';
import { buildsInSliceSandboxes } from '../modules/sandboxes/slice-mode.js';
import { settleSlicedRun } from '../modules/sandboxes/slice-recovery.js';
import { toApiId } from '@graph-execution-cloud/shared';
import { buildRunnerConfig } from './config.js';
import { sliceCheckpointKey } from './handlers/checkpoint-saved.js';
import {
  closeDownloads,
  downloadsOpen,
  openDownloads,
  toolchainKey,
} from '../egress/downloads.js';
import { demoPrefix } from './handlers/finished.js';
import { onDrain } from '../lib/drain.js';
import { opsAlert } from '../lib/ops-alert.js';
import {
  describeError,
  isTransientPgError,
  pgErrorOf,
} from '../lib/pg-errors.js';
import { InvalidTransition } from '../lib/errors.js';
import { moveRun } from '../modules/runs/state.js';
import { applyEvent, type EventContext } from './handlers/index.js';

/** The endpoints the runner calls (implementation guide §10), all behind `requireRunToken`. */

const UPLOAD_URL_TTL_SECONDS = 3600;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENGINE_TASK_ID_RE = /^[\w.-]{1,128}$/;

/**
 * A new sandbox's sign-in on `hello`: no link and no sign-in deadline yet (the first accepted
 * link starts it), and a link due within `SIGN_IN_LINK_DUE_MS` (run-retry PRD §7.11).
 */
const signInStart = (now: Date) => ({
  signInExpiresAt: null,
  signInLinkDueAt: new Date(now.getTime() + SIGN_IN_LINK_DUE_MS),
  signInUrl: null,
  signInUserCode: null,
});

/** The id of the synthetic `sign_in_code` command: the code's delivery id (its `sign_in_codes` row). */
export const SIGN_IN_COMMAND_PREFIX = 'signin:';

const RawEventBatch = z.object({
  seq: z.number().int().min(1),
  events: z.array(z.unknown()).max(MAX_EVENTS_PER_BATCH),
});

const signInCommand = (d: SignInDelivery): RunnerCommand => ({
  id: SIGN_IN_COMMAND_PREFIX + d.deliveryId,
  type: 'sign_in_code',
  payload: { code: d.code },
});

/** The run's commands the sandbox hasn't acked: those for it and those for any sandbox of the run. */
async function unackedCommands(
  deps: Deps,
  runId: string,
  sandboxId: string,
): Promise<RunnerCommand[]> {
  const rows = await deps.db
    .select()
    .from(runnerCommands)
    .where(
      and(
        eq(runnerCommands.runId, runId),
        isNull(runnerCommands.ackedAt),
        or(
          isNull(runnerCommands.sandboxId),
          eq(runnerCommands.sandboxId, sandboxId),
        ),
      ),
    )
    .orderBy(asc(runnerCommands.createdAt), asc(runnerCommands.id));
  return rows.map(
    (r) => ({ id: r.id, type: r.type, payload: r.payload }) as RunnerCommand,
  );
}

/**
 * A resumed API key run's new main sandbox said hello (R9): the run goes on where its checkpoint
 * was saved (through `recovering`, as after a lost sandbox), and once it is `running` the slices
 * the cancel stopped get their sandboxes again (`scheduleSlices`, restoring their checkpoints).
 */
async function goOnAfterResume(
  tx: Tx,
  deps: Deps,
  runId: string,
  now: Date,
): Promise<void> {
  await moveRun(
    tx,
    runId,
    'recovering',
    {},
    { logger: deps.logger, now, eventData: { resumed: true } },
  );
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for('update');
  const to = await resumeRecoveredRun(tx, deps, run!, now);
  if (to === 'running' && buildsInSliceSandboxes(run!)) {
    await scheduleSlices(tx, deps, runId);
    await settleSlicedRun(tx, deps, runId);
  }
}

/** Every accepted call: the sandbox reported now, and a sandbox still `creating` is `running`. */
async function touch(deps: Deps, sandboxId: string): Promise<void> {
  const now = deps.clock.now();
  await deps.db
    .update(sandboxes)
    .set({
      lastSeenAt: now,
      status: sql`case when ${sandboxes.status} = 'creating' then 'running' else ${sandboxes.status} end`,
    })
    .where(eq(sandboxes.id, sandboxId));
}

export const runnerRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.post('/hello', async (req): Promise<RunnerConfig> => {
    const { run, sandbox } = await requireRunToken(req, deps);
    const body = parse(HelloRequest, req.body);
    if (body.generation !== sandbox.generation) throw staleSandbox();

    await withTx(deps.db, async (tx) => {
      const now = deps.clock.now();
      // Lock order: run → sandbox. The status the move starts from is read under the run lock: a
      // hello that arrives twice (or after the run moved on) changes nothing.
      const [locked] = await tx
        .select({
          status: runs.status,
          cancelRequestedAt: runs.cancelRequestedAt,
          recoveryCount: runs.recoveryCount,
        })
        .from(runs)
        .where(eq(runs.id, run.id))
        .for('update');
      await tx
        .update(sandboxes)
        .set({
          status: 'running',
          lastSeenAt: now,
          updatedAt: now,
          // A runner that doesn't send its version leaves the column as it is.
          ...(body.runnerVersion ? { runnerVersion: body.runnerVersion } : {}),
        })
        .where(eq(sandboxes.id, sandbox.id));
      await appendProgress(tx, run.id, 'The workspace is up and connected');
      // Only the main sandbox moves the run's status; a slice sandbox joins a `running` run.
      if (sandbox.job !== 'main') {
        /* nothing to move */
      } else if (locked?.status === 'starting') {
        // A stored login (`CLAUDE_CODE_OAUTH_TOKEN`, local development) skips the sign-in.
        if (needsSignIn(run, deps.config)) {
          // The 30-minute window starts at the first accepted link (`sign_in_url`); until then
          // the sandbox has 10 minutes to show one (run-retry PRD §7.11).
          await moveRun(tx, run.id, 'signing_in', signInStart(now), {
            logger: deps.logger,
            now,
          });
        } else if (locked.recoveryCount > 0) {
          // A resumed run (R9): it goes on where its checkpoint was saved, and its stopped
          // slices get their sandboxes again.
          await goOnAfterResume(tx, deps, run.id, now);
        } else {
          await moveRun(
            tx,
            run.id,
            'setting_up',
            {},
            {
              logger: deps.logger,
              now,
            },
          );
        }
      } else if (locked?.status === 'recovering') {
        // The newest generation after a recovery (older ones got 410 from `requireRunToken`).
        if (locked.cancelRequestedAt) {
          // Cancelled with finished work (PRD 7.12): no sign-in and no more work, only the
          // drafts (`cancelRequested` in the config).
          await moveRun(
            tx,
            run.id,
            'opening_prs',
            {},
            {
              logger: deps.logger,
              now,
            },
          );
        } else if (needsSignIn(run, deps.config)) {
          // A new sandbox has no sign-in (PRD 7.3): signing in comes first; `signed_in` moves the
          // run back to where it was.
          await moveRun(tx, run.id, 'signing_in', signInStart(now), {
            logger: deps.logger,
            now,
            eventData: { reason: 'recovery' },
          });
          await notify(tx, deps, {
            userId: run.userId,
            kind: 'sign_in_needed',
            runId: run.id,
            dedupeKey: `sign_in_needed:${run.id}:${sandbox.generation}`,
            text: SIGN_IN_AGAIN_TEXT,
            href: `/runs/${toApiId('run', run.id)}`,
          });
        } else {
          await resumeRecoveredRun(tx, deps, run, now);
        }
      }
    });
    req.log.info(
      {
        runId: run.id,
        sandboxId: sandbox.id,
        generation: sandbox.generation,
        job: sandbox.job,
        sliceId: sandbox.sliceId,
        runnerVersion: body.runnerVersion ?? null,
      },
      'sandbox said hello',
    );
    // The answer holds decrypted test secrets: never log it.
    return buildRunnerConfig(deps, run, sandbox);
  });

  /** The same configuration as `hello`, changing nothing (e.g. to pick up a test secret just added). */
  app.get('/config', async (req): Promise<RunnerConfig> => {
    const { run, sandbox } = await requireRunToken(req, deps);
    await touch(deps, sandbox.id);
    // The answer holds decrypted test secrets: never log it.
    return buildRunnerConfig(deps, run, sandbox);
  });

  app.post(
    '/events',
    { bodyLimit: 10 * 1024 * 1024 },
    async (req): Promise<OkResponse> => {
      const { run, sandbox } = await requireRunToken(req, deps);
      // Events are parsed one by one below: one that doesn't parse is skipped and alerted, not a
      // reason to refuse the batch (R10).
      const batch = parse(RawEventBatch, req.body);
      // An engine graph over 512 KB refuses the whole batch, before anything is stored, whatever
      // the route's own body limit.
      for (const event of batch.events as { type?: unknown }[]) {
        if (
          event?.type === 'engine_graph' &&
          Buffer.byteLength(JSON.stringify(event)) > MAX_ENGINE_GRAPH_BYTES
        ) {
          throw new AppError(
            400,
            'engine_graph_too_large',
            'The engine graph is over 512 KB.',
          );
        }
      }
      await touch(deps, sandbox.id);

      await withTx(deps.db, async (tx) => {
        // Lock order: run → sandbox → questions, as everywhere. An answer holds the run and then
        // needs the sandbox (its command's foreign key): the other way round here would deadlock.
        await tx
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.id, run.id))
          .for('update');
        const [locked] = await tx
          .select()
          .from(sandboxes)
          .where(eq(sandboxes.id, sandbox.id))
          .for('update');
        if (!locked) throw staleSandbox();
        if (batch.seq <= locked.lastEventSeq) return;
        const ctx: EventContext = { tx, deps, run, sandbox: locked };
        for (const raw of batch.events) {
          const parsed = RunnerEvent.safeParse(raw);
          if (!parsed.success) {
            opsAlert(deps.logger, {
              runId: run.id,
              sandboxId: sandbox.id,
              job: sandbox.job,
              check: 'bad_event',
              kind: 'ours',
              cause: `Skipped an event that doesn't parse: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
            });
            continue;
          }
          const event = parsed.data;
          // Each event in its own savepoint: one that fails to apply is skipped and alerted, the
          // rest of the batch is applied (R10). A temporary database error (a deadlock, a lock
          // timeout, a lost connection) isn't the event's fault: the whole batch is refused with a
          // 5xx and nothing of it is kept, the runner sends it again, and its seq makes that safe.
          // Skipping it would lose the event for good (a slice's draft PR, say).
          try {
            await tx.transaction(async (sp) => {
              await applyEvent({ ...ctx, tx: sp }, event);
            });
          } catch (err) {
            if (isTransientPgError(err)) {
              deps.logger.warn(
                {
                  runId: run.id,
                  sandboxId: sandbox.id,
                  event: event.type,
                  pg: pgErrorOf(err),
                },
                'an event hit a temporary database error: the batch is refused, the runner sends it again',
              );
              throw err;
            }
            opsAlert(deps.logger, {
              runId: run.id,
              sandboxId: sandbox.id,
              job: sandbox.job,
              check:
                err instanceof InvalidTransition
                  ? 'invalid_transition'
                  : 'bad_event',
              kind: 'ours',
              cause: `Skipped a ${event.type} event: ${describeError(err)}`,
            });
          }
        }
        await tx
          .update(sandboxes)
          .set({ lastEventSeq: batch.seq, lastSeenAt: deps.clock.now() })
          .where(eq(sandboxes.id, sandbox.id));
      });
      return { ok: true };
    },
  );

  /**
   * The sandbox's one download window (egress/downloads.ts): the runner opens it before any repo
   * code runs and closes it, for good, before the first install command or agent.
   */
  app.post('/downloads/open', async (req): Promise<OkResponse> => {
    const { run, sandbox } = await requireRunToken(req, deps);
    await touch(deps, sandbox.id);
    if (!(await openDownloads(deps, sandbox.id)))
      throw new AppError(
        409,
        'downloads_closed',
        'This sandbox’s download window was already used, or the sandbox started too long ago.',
      );
    deps.logger.info(
      { runId: run.id, sandboxId: sandbox.id },
      'download window opened',
    );
    return { ok: true };
  });

  app.post('/downloads/close', async (req): Promise<OkResponse> => {
    const { run, sandbox } = await requireRunToken(req, deps);
    const body = parse(DownloadsCloseRequest, req.body ?? {});
    await touch(deps, sandbox.id);
    await closeDownloads(deps, run, sandbox, body.saved);
    deps.logger.info(
      { runId: run.id, sandboxId: sandbox.id, saved: body.saved },
      'download window closed',
    );
    return { ok: true };
  });

  /** Heartbeats have their own route: never queued behind event batches (R10). */
  app.post('/heartbeat', async (req): Promise<OkResponse> => {
    const { sandbox } = await requireRunToken(req, deps);
    await touch(deps, sandbox.id);
    return { ok: true };
  });

  app.get('/commands', async (req): Promise<CommandsResponse> => {
    const { run, sandbox } = await requireRunToken(req, deps);
    const { wait } = parse(CommandsQuery, req.query);
    await touch(deps, sandbox.id);

    // Sign-in codes come from `sign_in_codes` (stored encrypted, R4.1), never from `runner_commands`.
    // Each look replaces the last one, so a code is in the answer once.
    let codes: SignInDelivery[] = [];
    const readCodes = async () => {
      codes = await pendingCodes(deps.db, deps, run.id);
    };
    await readCodes();
    let commands = await unackedCommands(deps, run.id, sandbox.id);
    if (commands.length === 0 && codes.length === 0 && wait > 0) {
      // No transaction is open while waiting.
      await new Promise<void>((resolve) => {
        let done = false;
        let unregisterDrain = () => {};
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          unsubscribe();
          unsubscribeCodes();
          unregisterDrain();
          req.raw.off('close', finish);
          resolve();
        };
        const timer = setTimeout(finish, wait * 1000);
        const unsubscribe = deps.listener.on(
          RUNNER_COMMANDS_CHANNEL,
          (p: { runId?: string }) => {
            if (p?.runId === run.id) finish();
          },
        );
        const unsubscribeCodes = deps.signInRelay.subscribe(run.id, finish);
        req.raw.once('close', finish);
        // On shutdown, answer now with what there is; the runner polls again.
        unregisterDrain = onDrain(finish);
        // A command or code stored between the first query and the subscription would be missed: look once more.
        deps.listener
          .ready()
          .then(() =>
            Promise.all([
              unackedCommands(deps, run.id, sandbox.id),
              pendingCodes(deps.db, deps, run.id),
            ]),
          )
          .then(([c, k]) => {
            if (c.length > 0 || k.length > 0) finish();
          })
          .catch(() => {});
      });
      commands = await unackedCommands(deps, run.id, sandbox.id);
      await readCodes();
    }
    // Read after the wait: an `ai_limit` or the gateway may have stored a newer reset meanwhile.
    const [fresh] = await deps.db
      .select({ aiResetsAt: runs.aiResetsAt })
      .from(runs)
      .where(eq(runs.id, run.id));
    // The answer may hold a sign-in code: never log it.
    return {
      commands: [...codes.map(signInCommand), ...commands],
      aiResetsAt: fresh?.aiResetsAt?.toISOString() ?? null,
      now: deps.clock.now().toISOString(),
    };
  });

  app.post<{ Params: { id: string } }>(
    '/commands/:id/ack',
    async (req): Promise<OkResponse> => {
      const { run, sandbox } = await requireRunToken(req, deps);
      const { id } = req.params;
      if (id.startsWith(SIGN_IN_COMMAND_PREFIX)) {
        // Never touches `runner_commands`: the code's row goes (accepted or rejected) and the
        // answer goes back to the waiting `submit_sign_in_code`.
        const deliveryId = id.slice(SIGN_IN_COMMAND_PREFIX.length);
        if (!UUID_RE.test(deliveryId)) {
          throw new AppError(
            404,
            'command_not_found',
            `Command ${id} doesn't exist for this run.`,
          );
        }
        const body = parse(SignInCodeAck, req.body ?? {});
        await deleteCode(deps.db, deliveryId, run.id);
        await deps.signInRelay.ack(run.id, deliveryId, body);
        return { ok: true };
      }
      const notFound = () =>
        new AppError(
          404,
          'command_not_found',
          `Command ${id} doesn't exist for this run.`,
        );
      if (!UUID_RE.test(id)) throw notFound();
      const [row] = await deps.db
        .select({
          id: runnerCommands.id,
          type: runnerCommands.type,
          ackedAt: runnerCommands.ackedAt,
          createdAt: runnerCommands.createdAt,
        })
        .from(runnerCommands)
        .where(and(eq(runnerCommands.id, id), eq(runnerCommands.runId, run.id)))
        .limit(1);
      if (!row) throw notFound();
      const ackError = (req.body as { error?: unknown } | null)?.error;
      if (typeof ackError === 'string')
        deps.logger.warn(
          { runId: run.id, commandId: id, error: ackError.slice(0, 500) },
          'runner acknowledged a command with an error',
        );
      if (!row.ackedAt) {
        const now = deps.clock.now();
        await deps.db
          .update(runnerCommands)
          .set({ ackedAt: now })
          .where(
            and(eq(runnerCommands.id, id), isNull(runnerCommands.ackedAt)),
          );
        deps.logger.info(
          {
            runId: run.id,
            sandboxId: sandbox.id,
            type: row.type,
            commandId: id,
            msToAck: now.getTime() - row.createdAt.getTime(),
          },
          'runner command acked',
        );
      }
      return { ok: true };
    },
  );

  app.post('/uploads', async (req): Promise<UploadResponse> => {
    const { run, sandbox } = await requireRunToken(req, deps);
    const body = parse(UploadRequest, req.body);
    await touch(deps, sandbox.id);
    let key: string;
    if (body.kind === 'checkpoint') {
      // A slice sandbox has its own checkpoint, so it never overwrites the run's (R5).
      key =
        sandbox.job === 'slice' && sandbox.sliceId
          ? sliceCheckpointKey(run.id, sandbox.sliceId)
          : `runs/${run.id}/checkpoint.tar.gz`;
    } else if (
      body.kind === 'bundle' ||
      body.kind === 'demo_file' ||
      body.kind === 'slice_bundle'
    ) {
      const runRepoId = body.runRepoId ?? '';
      const repo = UUID_RE.test(runRepoId)
        ? (
            await deps.db
              .select({ id: runRepos.id })
              .from(runRepos)
              .where(
                and(eq(runRepos.id, runRepoId), eq(runRepos.runId, run.id)),
              )
              .limit(1)
          )[0]
        : undefined;
      if (!repo)
        throw new AppError(
          400,
          'invalid_run_repo',
          'Give the runRepoId of one of this run’s repos.',
        );
      if (body.kind === 'slice_bundle' && body.sliceSeq === undefined)
        throw new AppError(
          400,
          'invalid_slice',
          'Give the sliceSeq of the slice whose branches the bundle holds.',
        );
      // `.gx/demo.md` of a repo (PRD pr-before-demo), next to the other demo objects. A slice's
      // bundle (run-retry PRD §7.8) gets a new key each time, so a bundle sent again is new.
      key =
        body.kind === 'bundle'
          ? `runs/${run.id}/bundles/${repo.id}.bundle`
          : body.kind === 'slice_bundle'
            ? `runs/${run.id}/bundles/${repo.id}-s${body.sliceSeq}-${deps.clock.now().getTime().toString(36)}${Math.random().toString(36).slice(2, 8)}.bundle`
            : `runs/${run.id}/demo/demo-file-${repo.id}.md`;
    } else if (body.kind === 'toolchain') {
      // Only while the window is open: no repo code has run in the sandbox yet, so nothing in it
      // can have changed the files. The key is the run's own: no other run reads it.
      if (!(await downloadsOpen(deps.db, sandbox.id, deps.clock.now())))
        throw new AppError(
          409,
          'downloads_closed',
          'Runtime versions can be saved only while the sandbox’s download window is open.',
        );
      key = toolchainKey(run.id);
    } else if (body.kind === 'demo_video') {
      key = `${demoPrefix(run.id, body.sliceSeq)}video-${body.index ?? 0}.mp4`;
    } else if (body.kind === 'demo_gif') {
      key = body.index
        ? `${demoPrefix(run.id, body.sliceSeq)}video-${body.index}.gif`
        : `${demoPrefix(run.id, body.sliceSeq)}demo.gif`;
    } else if (body.kind === 'demo_manifest') {
      key = `${demoPrefix(run.id, body.sliceSeq)}manifest.json`;
    } else {
      const engineTaskId = body.engineTaskId ?? '';
      if (!ENGINE_TASK_ID_RE.test(engineTaskId)) {
        throw new AppError(
          400,
          'invalid_engine_task_id',
          'Give the engineTaskId of the transcript’s task.',
        );
      }
      key = `runs/${run.id}/transcripts/${engineTaskId}.jsonl`;
    }
    return {
      url: await deps.store.presignPut(key, UPLOAD_URL_TTL_SECONDS),
      key,
    };
  });
};
