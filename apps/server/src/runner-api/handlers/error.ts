import { gitHostText } from '@graph-execution-cloud/contracts';
import { runs, slices, tasks } from '@graph-execution-cloud/db';
import { redact, toApiId } from '@graph-execution-cloud/shared';
import { and, eq } from 'drizzle-orm';
import { opsAlert } from '../../lib/ops-alert.js';
import { notify } from '../../modules/notifications/service.js';
import { githubWaitFor } from '../../modules/prs/repo-access-lost.js';
import { endRun } from '../../modules/runs/service.js';
import {
  demoAttemptOver,
  skippedDemo,
} from '../../modules/sandboxes/demo-jobs.js';
import { recoverRun } from '../../modules/sandboxes/recovery.js';
import type { EventHandler } from './index.js';
import { findTask, runSecretValues } from './task-row.js';

/**
 * The failed command and its output from the runner's setup error
 * (`<repo>: \`<command>\` failed. Add …` then the output); the whole cause as output otherwise.
 */
function setupFailure(cause: string): {
  setupCommand?: string;
  logTail: string;
} {
  const [first = '', ...rest] = cause.split('\n');
  const m = /`([^`]+)` failed\./.exec(first);
  return m
    ? { setupCommand: m[1]!, logTail: rest.join('\n') }
    : { logTail: cause };
}

/**
 * R3: the runner classified its error. `ours`: recover from the last checkpoint (at most
 * `MAX_RECOVERIES` replacements per sandbox job), then end `failed` / `internal_error`. `user`: end `failed` /
 * `setup_failed` with the carried message. `work`: never ends the run; it marks the task.
 */
export const error: EventHandler<'error'> = async (ctx, event) => {
  const { run, deps, tx } = ctx;
  const detail = event.detail ? ` ${event.detail}` : '';
  const cause = `${event.cause}${detail}`;
  deps.logger.warn(
    { runId: run.id, kind: event.kind, step: event.step },
    'runner reported an error',
  );
  if (event.kind === 'work') {
    const m = /^task:(.+)$/.exec(event.step);
    const sl = /^slice:(\d+)$/.exec(event.step);
    const task = m ? await findTask(ctx, m[1]!, event.type) : null;
    if (sl) {
      await tx
        .update(slices)
        .set({
          failureReason: cause.slice(0, 500),
          updatedAt: deps.clock.now(),
        })
        .where(and(eq(slices.runId, run.id), eq(slices.seq, Number(sl[1]))));
      deps.logger.warn(
        { runId: run.id, step: event.step, cause: cause.slice(0, 300) },
        'work error on a slice',
      );
    } else if (!task)
      deps.logger.warn(
        { runId: run.id, step: event.step, cause: cause.slice(0, 300) },
        'work error matched no task',
      );
    if (task)
      await tx
        .update(tasks)
        .set({
          failureCause: [...redact(cause, await runSecretValues(ctx))]
            .slice(0, 500)
            .join(''),
          updatedAt: deps.clock.now(),
        })
        .where(eq(tasks.id, task.id));
    return;
  }
  // A demo sandbox's error (it couldn't clone, apply the bundles or install) is a failed demo
  // attempt, whoever's it is (R13): the run goes on.
  if (ctx.sandbox.job === 'demo' && !event.step.startsWith('command:')) {
    opsAlert(deps.logger, {
      runId: run.id,
      sandboxId: ctx.sandbox.id,
      job: 'demo',
      step: event.step,
      check: 'error_event',
      kind: event.kind,
      cause,
    });
    const detail = [...redact(event.cause, await runSecretValues(ctx))]
      .slice(0, 500)
      .join('');
    await demoAttemptOver(
      tx,
      deps,
      ctx.sandbox,
      skippedDemo('app_not_started', detail),
    );
    return;
  }
  if (event.kind === 'user') {
    await endRun(tx, deps, run.id, {
      status: 'failed',
      endReason: 'setup_failed',
      detailContext: setupFailure(cause),
      patch: { endKind: 'user', endCause: cause.slice(0, 2000) },
    });
    return;
  }
  // The arbiter gave an invalid reply or failed: alerted, nothing else (the runner retries, then
  // asks the user without AI). The step is `agent_invalid:<agent>:<id>`.
  if (event.step.startsWith('agent_invalid:')) {
    opsAlert(deps.logger, {
      runId: run.id,
      sandboxId: ctx.sandbox.id,
      job: ctx.sandbox.job,
      step: event.step,
      check: 'agent_invalid',
      kind: 'ours',
      cause,
    });
    return;
  }
  // A checkpoint that failed to save: alerted, retried at the next trigger. The runner itself
  // fails with an `ours` error after three in a row, and that one replaces the sandbox.
  if (event.step === 'checkpoint_failed') {
    opsAlert(deps.logger, {
      runId: run.id,
      sandboxId: ctx.sandbox.id,
      job: ctx.sandbox.job,
      step: event.step,
      check: 'checkpoint_failed',
      kind: 'ours',
      cause,
    });
    return;
  }
  // The clone failed because GitHub was disconnected or its token revoked, or because we lost
  // access to the repo (the egress got a 404 or 403 and blocked the run as `repo_access_lost`,
  // R4.5): not ours, no alert, no recovery.
  if (event.step === 'clone' && (await cloneBlockedByGitHub(ctx))) return;
  opsAlert(deps.logger, {
    runId: run.id,
    sandboxId: ctx.sandbox.id,
    job: ctx.sandbox.job,
    step: event.step,
    check: 'error_event',
    kind: 'ours',
    cause,
  });
  // A command handler that threw (a bad answer, a failed approval) says nothing about the
  // sandbox: it is alerted and acknowledged with the error, not replaced.
  if (event.step.startsWith('command:')) return;
  // A slice or demo sandbox is replaced from its own checkpoint (R5, the watchdog); recovering the
  // run's main sandbox for it would replace the wrong one.
  if (ctx.sandbox.job !== 'main') return;
  await recoverRun(
    tx,
    deps,
    run.id,
    'runner_error',
    ctx.sandbox.generation,
    event.cause,
  );
};

/**
 * A clone that failed because the user's GitHub is disconnected or revoked, or because we lost
 * access to the repo (R4.5). A slice sandbox's slice then waits for GitHub (the watchdog finds its
 * sandbox gone, `replaceSandbox` → `holdSliceForGitHub`), without a recovery. The main sandbox
 * clones only while the run sets up, before anything was built: there are no PRs to wait for, so
 * the run ends `failed` / `github_revoked` or `repo_access_lost`, refunded.
 */
async function cloneBlockedByGitHub(
  ctx: Parameters<EventHandler<'error'>>[0],
): Promise<boolean> {
  const { tx, deps } = ctx;
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, ctx.run.id))
    .for('update');
  const wait = run && (await githubWaitFor(tx, run));
  if (!run || !wait) return false;
  const repo = wait.lost?.repo;
  deps.logger.info(
    { runId: run.id, job: ctx.sandbox.job, repo },
    repo
      ? 'the clone failed: we lost access to the repo'
      : 'the clone failed: GitHub isn’t connected',
  );
  if (ctx.sandbox.job !== 'main') return true;
  if (!repo) {
    await notify(tx, deps, {
      userId: run.userId,
      kind: 'run_failed',
      runId: run.id,
      dedupeKey: `run_failed:${run.id}`,
      text: `${run.title}: the run failed because GitHub was disconnected. Reconnect GitHub, then start it again.`,
      href: `/runs/${toApiId('run', run.id)}`,
    });
    await endRun(tx, deps, run.id, {
      status: 'failed',
      endReason: 'github_revoked',
      endDetail: GITHUB_LOST_BEFORE_START,
      patch: {
        githubBlockedAt: null,
        endKind: 'user',
        endCause: gitHostText('GitHub was disconnected.'),
      },
    });
    return true;
  }
  await endRun(tx, deps, run.id, {
    status: 'failed',
    endReason: 'repo_access_lost',
    endDetail: `${repoAccessLostBeforeStart(repo)} You weren't charged.`,
    // The repo went away on the user's side, not ours. Nothing waits for the access any more:
    // the run page shows no hold.
    patch: {
      githubBlockedAt: null,
      endKind: 'user',
      endCause: `Lost access to ${repo}.`,
    },
  });
  return true;
}

/** Why a run whose user's GitHub was disconnected or revoked while it set up ended. */
export const GITHUB_LOST_BEFORE_START =
  "GitHub was disconnected before the run could start, so nothing was built. Reconnect GitHub in Settings, then start the run again. You weren't charged.";

/** Why a run that lost access to its repo while setting up ended. */
export const repoAccessLostBeforeStart = (repo: string): string =>
  `We lost access to ${repo} before the run could start, so nothing was built.`;
