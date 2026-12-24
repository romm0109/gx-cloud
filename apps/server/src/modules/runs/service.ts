import {
  BUILTIN_NAMES,
  PROVIDER_LABELS,
  RUN_PHASE_LABELS,
  RUN_STATUS_LABELS,
  type DecisionView,
  type PublishState,
  type PrView,
  type QuestionView,
  type EndReason,
  type RunDetail,
  type RunReviewerView,
  type RunEndView,
  type RunsFilter,
  type SignInView,
  type RunStatusForAgent,
  type RunSummary,
  type SliceSummaryView,
  type SliceView,
  type StartRunInput,
  type TaskView,
  reviewerNodeId,
} from '@graph-execution-cloud/contracts';
import {
  ACTIVE_RUN_STATUSES,
  decisions,
  ENDED_RUN_STATUSES,
  escalations,
  HOLDING_RUN_STATUSES,
  questionBlocks,
  questions,
  repoReviewers,
  runRepos,
  runs,
  sandboxes,
  sandboxRequests,
  sliceRepos,
  slices,
  taskDeps,
  tasks,
  users,
  withTx,
  type Db,
  type Tx,
} from '@graph-execution-cloud/db';
import { opsAlert } from '../../lib/ops-alert.js';
import {
  queueGrant,
  queuePosition,
  requestSandbox,
  slicesWaitingForSandbox,
} from '../sandboxes/admission.js';
import {
  buildReviewersFile,
  checkReviewersFile,
} from '../repos/reviewers-file.js';
import { CONTACT_EMAIL, fromApiId, toApiId } from '@graph-execution-cloud/shared';
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import type { UserRow } from '../../lib/auth.js';
import { AppError } from '../../lib/errors.js';
import { appendRunEvent } from '../events/service.js';
import { resumableUntil, resumeSlices } from './resumable.js';
import { activityView } from '../events/stream.js';
import { blockedTaskIds } from './blocked.js';
import { openQuestionViews } from '../questions/service.js';
import {
  LOW_BALANCE_MS,
  planLabel,
  type PlanLimits,
} from '../usage/limits.js';
import { balanceOf, notifyNoBalance } from '../usage/balance.js';
import { formatCompute } from '../deadlines/compute.js';
import { checkStart } from './checks.js';
import { moveRun } from './state.js';
import { precheckPrd } from '../prd/precheck.js';
import { endDetailFor, type EndDetailContext } from './end-details.js';
import { isRefunded, refundHours } from '../usage/service.js';
import { closeStretch, computeUsedMs } from './compute.js';

/**
 * Runs: the state machine every run feature uses (`moveRun`, `endRun`), starting a
 * run (PRD 6.2, architecture 5.1) and the run views for the dashboard and the coding agent.
 */

type RunRow = typeof runs.$inferSelect;
type EndStatus = 'done' | 'partial' | 'cancelled' | 'failed';

const ACTIVE = new Set<string>(ACTIVE_RUN_STATUSES);
const isActive = (status: string) => ACTIVE.has(status);
const HOLDING = new Set<string>(HOLDING_RUN_STATUSES);
/** Active, or holding (`waiting_for_github`): the run hasn't ended yet. */
const isLive = (status: string) => isActive(status) || HOLDING.has(status);

/* ---------------- State machine ---------------- */

/**
 * Who owned the end: `ours` for an internal error, `user` for a failed setup (still refunded:
 * `isRefunded` refunds every `failed` end, R4.7), `work` when the
 * work didn't all finish (a partial run, or the compute limit), else `none` (a cancel, and the
 * AI provider staying unavailable, `ai_unavailable`).
 */
export function endKindFor(
  status: EndStatus,
  endReason: EndReason | null,
): 'ours' | 'user' | 'work' | 'none' {
  if (endReason === 'internal_error') return 'ours';
  if (endReason === 'setup_failed') return 'user';
  if (endReason === 'compute_limit') return 'work';
  if (status === 'partial' && endReason === null) return 'work';
  return 'none';
}

/** The user's time zone (IANA), or undefined when unset. */
async function userTimezone(tx: Tx, userId: string): Promise<string | undefined> {
  const [row] = await tx
    .select({ timezone: users.timezone })
    .from(users)
    .where(eq(users.id, userId));
  return row?.timezone ?? undefined;
}

async function lockRun(tx: Tx, runId: string): Promise<RunRow | undefined> {
  const [row] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for('update');
  return row;
}

/**
 * Ends the run: stops compute, records the end, withdraws open questions, refunds when
 * `isRefunded` says so and queues `destroy_sandbox`. Without an `endDetail`, the plain
 * explanation comes from `endDetailFor`. Safe to call twice: the second call changes nothing.
 */
export async function endRun(
  tx: Tx,
  deps: Pick<Deps, 'jobs' | 'clock' | 'logger'>,
  runId: string,
  end: {
    status: EndStatus;
    endReason: EndReason | null;
    endDetail?: string | null;
    /** The cause, the failed setup command and its output, for `endDetailFor`. */
    detailContext?: Pick<
      EndDetailContext,
      'cause' | 'setupCommand' | 'logTail'
    >;
    /** More columns to set with the end (e.g. `endDetail`). */
    patch?: Partial<typeof runs.$inferInsert>;
    /** Refunded whatever `isRefunded` says (a cancel while waiting for GitHub). */
    refund?: boolean;
  },
): Promise<{ changed: boolean; refunded: boolean }> {
  const run = await lockRun(tx, runId);
  if (!run || !isLive(run.status)) return { changed: false, refunded: false };
  const now = deps.clock.now();

  const taskRows = await tx
    .select({ seq: tasks.seq, state: tasks.state, sliceId: tasks.sliceId })
    .from(tasks)
    .where(eq(tasks.runId, runId));
  const sliceRows = await tx
    .select({ id: slices.id, seq: slices.seq, state: slices.state })
    .from(slices)
    .where(eq(slices.runId, runId));
  // A slice that failed on our side (R5) marked the run `ours` before its PRs were published.
  const endKind =
    end.patch?.endKind ??
    (run.endKind === 'ours' ? 'ours' : endKindFor(end.status, end.endReason));
  const merged = taskRows.filter((t) => t.state === 'merged').length;
  // Recorded before the refund, so the refund covers the last stretch too.
  const usedMs = await closeStretch(tx, run, now);
  // Marks when the run last counted, so a stop sent before the end isn't taken as sent for a
  // later stretch (a resume).
  if (run.computeCountingSince) {
    await appendRunEvent(tx, { runId, type: 'compute.paused', data: { usedMs } });
  }
  const refundReason = end.endReason ?? endKind;
  let refunded = false;
  if (
    end.refund ||
    isRefunded({
      status: end.status,
      endReason: end.endReason,
      endKind,
      mergedTasks: merged,
    })
  ) {
    refunded = await refundHours(tx, run, refundReason, now);
  }
  const endDetail =
    end.endDetail ??
    endDetailFor(end.endReason, {
      status: end.status,
      merged,
      notDone: taskRows.filter((t) => t.state === 'not_done').map((t) => t.seq),
      dropped: taskRows.filter((t) => t.state === 'dropped').map((t) => t.seq),
      ...end.detailContext,
      // A draft PR exists only for a slice that didn't pass but has merged tasks.
      ...(sliceRows.length > 1
        ? {
            skippedSlices: sliceRows
              .filter((s) => s.state === 'skipped')
              .map((s) => s.seq),
            noDraftPr: !sliceRows.some(
              (s) =>
                s.state !== 'passed' &&
                s.state !== 'skipped' &&
                taskRows.some(
                  (t) => t.sliceId === s.id && t.state === 'merged',
                ),
            ),
          }
        : {}),
      // When the AI provider's limit resets, in the user's time zone (`ai_unavailable`).
      ...(end.endReason === 'ai_unavailable' && futureAiResetsAt(run.aiResetsAt, now)
        ? {
            aiResetsAt: run.aiResetsAt!,
            timezone: await userTimezone(tx, run.userId),
            now,
          }
        : {}),
      // A repo's reason (a failing case), on the run repo or on one of its slice repos.
      notDoneReasons: [
        ...(
          await tx
            .select({ reason: runRepos.notDoneReason })
            .from(runRepos)
            .where(eq(runRepos.runId, runId))
        ).flatMap((r) => (r.reason ? [r.reason] : [])),
        ...(sliceRows.length > 0
          ? await tx
              .select({ reason: sliceRepos.notDoneReason })
              .from(sliceRepos)
              .where(
                inArray(
                  sliceRepos.sliceId,
                  sliceRows.map((s) => s.id),
                ),
              )
          : []
        ).flatMap((r) => (r.reason ? [r.reason] : [])),
      ],
    });

  await moveRun(
    tx,
    runId,
    end.status,
    {
      ...end.patch,
      endReason: end.endReason,
      endDetail,
      endKind,
      // Every end with a reason or a kind stores its cause (`end.cause` in `get_run_status`).
      endCause:
        end.patch?.endCause ??
        run.endCause ??
        (end.endReason !== null || endKind !== 'none' ? endDetail : null),
      endedAt: now,
      computeUsedMs: usedMs,
      computeCountingSince: null,
      signInUrl: null,
      signInUserCode: null,
      updatedAt: now,
    },
    { logger: deps.logger, now, eventData: { endReason: end.endReason } },
  );

  await tx
    .update(questions)
    .set({ status: 'withdrawn' })
    .where(and(eq(questions.runId, runId), eq(questions.status, 'open')));

  await destroyRunSandbox(tx, deps, runId);
  // Its sandboxes no longer wait for a slot, and the ones it frees go to the next requests.
  await tx
    .update(sandboxRequests)
    .set({ cancelledAt: now })
    .where(
      and(
        eq(sandboxRequests.runId, runId),
        isNull(sandboxRequests.grantedAt),
        isNull(sandboxRequests.cancelledAt),
      ),
    );
  await queueGrant(tx, deps);
  // Deletes the run's downloaded runtime versions and its checkpoints. A cancelled run's
  // checkpoints are kept for 7 days (resume): the job skips them, and the purge job deletes them then.
  await deps.jobs.add(
    tx,
    'delete_checkpoint',
    { runId },
    { jobKey: `delete_checkpoint:${runId}` },
  );

  deps.logger.info(
    { runId, status: end.status, endReason: end.endReason, refunded },
    'run ended',
  );
  if (end.status === 'failed')
    opsAlert(deps.logger, {
      runId,
      check: 'run_failed',
      kind: endKind === 'none' ? 'ours' : endKind,
      cause: end.patch?.endCause ?? endDetail ?? 'The run failed.',
    });
  return { changed: true, refunded };
}

/** Queues `destroy_sandbox` for every sandbox of the run that isn't destroyed yet (R4: on run end, all of them). */
export async function destroyRunSandbox(
  tx: Tx,
  deps: Pick<Deps, 'jobs'>,
  runId: string,
): Promise<void> {
  const live = await tx
    .select({
      id: sandboxes.id,
      generation: sandboxes.generation,
      job: sandboxes.job,
      sliceId: sandboxes.sliceId,
      providerId: sandboxes.providerSandboxId,
    })
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, runId), ne(sandboxes.status, 'destroyed')))
    .orderBy(desc(sandboxes.generation));
  for (const sandbox of live) {
    // `providerId` too, so the sandbox is still destroyed if the run is deleted first.
    await deps.jobs.add(
      tx,
      'destroy_sandbox',
      {
        runId,
        generation: sandbox.generation,
        job: sandbox.job,
        sliceId: sandbox.sliceId,
        sandboxId: sandbox.id,
        providerId: sandbox.providerId,
        reason: 'run_ended',
      },
      { jobKey: `destroy_sandbox:${runId}:${sandbox.id}` },
    );
  }
}

/* ---------------- Views ---------------- */

type ViewDeps = Pick<Deps, 'db' | 'config' | 'clock'>;

export const runNotFound = (id: string) =>
  new AppError(
    404,
    'run_not_found',
    `Run ${id} doesn't exist or belongs to another account.`,
  );

const runUrl = (deps: Pick<Deps, 'config'>, apiId: string) =>
  `${deps.config.APP_URL.replace(/\/$/, '')}/runs/${apiId}`;
const iso = (d: Date | null) => (d ? d.toISOString() : null);

/**
 * The run's `ai_resets_at` while it is still ahead; a time that passed (an earlier, short limit)
 * is unknown: it is never shown nor named in the end message.
 */
export function futureAiResetsAt(at: Date | null, now: Date): Date | null {
  return at && at.getTime() > now.getTime() ? at : null;
}

function computeView(r: RunRow, now: Date): RunSummary['compute'] {
  return {
    usedMs: computeUsedMs(r, now),
    counting: r.computeCountingSince !== null,
  };
}

/** `run_repos` without its heavy jsonb columns (engine graph up to 512 KB, reviewers, results), which only the run detail draws. */
const {
  engineGraph: _engineGraph,
  reviewers: _reviewers,
  reviewResults: _reviewResults,
  ...REPO_COLUMNS_LIGHT
} = getTableColumns(runRepos);

/** The reviewers of a run's snapshot (`run_repos.reviewers`), in file order; the built-ins when it is unreadable. */
export function runReviewers(snapshot: unknown): RunReviewerView[] {
  const list =
    snapshot && typeof snapshot === 'object'
      ? (snapshot as { reviewers?: unknown }).reviewers
      : undefined;
  const out: RunReviewerView[] = [];
  if (Array.isArray(list)) {
    for (const e of list) {
      if (!e || typeof e !== 'object') continue;
      const { id, name, blockAt } = e as Record<string, unknown>;
      if (typeof id !== 'string' || typeof name !== 'string') continue;
      out.push({
        id,
        nodeId: reviewerNodeId(id),
        name,
        block: blockAt === 'never' ? 'advice' : 'block',
      });
    }
  }
  if (out.length > 0) return out;
  return [
    {
      id: 'code',
      nodeId: '@reviewer',
      name: BUILTIN_NAMES.code,
      block: 'block',
    },
    {
      id: 'tester',
      nodeId: '@tester',
      name: BUILTIN_NAMES.tester,
      block: 'block',
    },
  ];
}

/**
 * The runs' summaries. `engineGraph` is filled only with `withGraph` (the run detail): lists and
 * other summaries never draw it, so they don't load it.
 */
async function summarize(
  deps: ViewDeps,
  db: Db | Tx,
  rows: RunRow[],
  opts: { withGraph?: boolean } = {},
): Promise<RunSummary[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const repoQuery = opts.withGraph
    ? db
        .select()
        .from(runRepos)
        .where(inArray(runRepos.runId, ids))
        .orderBy(asc(runRepos.position))
    : db
        .select({
          ...REPO_COLUMNS_LIGHT,
          engineGraph: sql<null>`null`,
          reviewers: sql<null>`null`,
          reviewResults: sql<null>`null`,
        })
        .from(runRepos)
        .where(inArray(runRepos.runId, ids))
        .orderBy(asc(runRepos.position));
  const [repoRows, counts, open] = await Promise.all([
    repoQuery,
    db
      .select({
        runId: tasks.runId,
        total: sql<string>`count(*)`,
        done: sql<string>`count(*) filter (where ${tasks.state} = 'merged')`,
      })
      .from(tasks)
      .where(inArray(tasks.runId, ids))
      .groupBy(tasks.runId),
    db
      .select({ runId: questions.runId, id: questions.id })
      .from(questions)
      .where(and(inArray(questions.runId, ids), eq(questions.status, 'open')))
      .orderBy(asc(questions.createdAt), asc(questions.id)),
  ]);
  const openRuns = new Set(open.map((q) => q.runId));
  // A queued run's place in the sandbox queue (R5), for the run list's "N ahead of you".
  const positions = new Map<string, number | null>(
    await Promise.all(
      rows
        .filter((r) => r.status === 'queued')
        .map(async (r) => [r.id, await queuePosition(db, r.id)] as const),
    ),
  );
  const refunded = new Set(
    rows.filter((r) => r.hoursRefundedAt !== null).map((r) => r.id),
  );
  const now = deps.clock.now();
  return rows.map((r) => {
    const id = toApiId('run', r.id);
    const active = isActive(r.status);
    const c = counts.find((x) => x.runId === r.id);
    return {
      id,
      title: r.title,
      status: r.status,
      provider: r.provider,
      endReason: r.endReason,
      endDetail: r.endDetail,
      repos: repoRows
        .filter((x) => x.runId === r.id)
        // Ordered by `position`, as in the runner's config: the index is the engine run's `r<n>:`.
        .map((x, position) => ({
          fullName: x.fullName,
          baseBranch: x.baseBranch,
          headBranch: x.headBranch,
          prNumber: x.prNumber,
          prUrl: x.prUrl,
          prState: x.prState,
          position,
          engineGraph: x.engineGraph ?? null,
          notDoneReason: x.notDoneReason ?? null,
          baselineFailures: x.baselineFailures,
          reviewers: opts.withGraph ? runReviewers(x.reviewers) : [],
          reviewResults: opts.withGraph ? (x.reviewResults ?? null) : null,
          repoSettingsPath: `/settings/repos/${x.fullName}`,
        })),
      tasksDone: Number(c?.done ?? 0),
      tasksTotal: Number(c?.total ?? 0),
      needsInput: active && openRuns.has(r.id),
      firstOpenQuestionId:
        active && openRuns.has(r.id)
          ? toApiId('q', open.find((q) => q.runId === r.id)!.id)
          : null,
      // Data model §7: "Paused" isn't stored. The run waits for the user with compute stopped.
      paused:
        active &&
        r.status !== 'signing_in' &&
        r.status !== 'recovering' &&
        r.computeCountingSince === null &&
        openRuns.has(r.id),
      compute: computeView(r, now),
      createdAt: r.createdAt.toISOString(),
      endedAt: iso(r.endedAt),
      url: runUrl(deps, id),
      refunded: refunded.has(r.id),
      queuePosition: positions.get(r.id) ?? null,
    };
  });
}

/** One run's summary by uuid, or null. */
export async function getRunSummary(
  deps: ViewDeps,
  runId: string,
  db: Db | Tx = deps.db,
): Promise<RunSummary | null> {
  const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
  return row ? (await summarize(deps, db, [row]))[0]! : null;
}

/** The caller's run by API id (`run_…`). Throws 404 run_not_found for a bad id or another user's run. */
export async function getOwnedRun(
  db: Db | Tx,
  userId: string,
  apiId: string,
): Promise<RunRow> {
  let id: string;
  try {
    id = fromApiId('run', apiId);
  } catch {
    throw runNotFound(apiId);
  }
  const [row] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.id, id), eq(runs.userId, userId)))
    .limit(1);
  if (!row) throw runNotFound(apiId);
  return row;
}

/** The run's sign-in while it's `signing_in`; `recovery` when its sandbox restarted (PRD 7.3). */
async function signInView(
  _db: Db | Tx,
  run: RunRow,
): Promise<SignInView | null> {
  if (run.status !== 'signing_in') return null;
  // A column, not a search of the event log: a run that was recovered signs in again.
  const reason = run.recoveryCount > 0 ? 'recovery' : 'start';
  return {
    url: run.signInUrl,
    userCode: run.signInUserCode,
    expiresAt: iso(run.signInExpiresAt),
    reason,
  };
}

export async function getRunDetail(
  deps: ViewDeps,
  userId: string,
  apiId: string,
): Promise<RunDetail> {
  const run = await getOwnedRun(deps.db, userId, apiId);
  const db = deps.db;
  const [summary] = await summarize(deps, db, [run], { withGraph: true });

  const [
    savedTasks,
    depRows,
    openQs,
    decisionRows,
    openEscalations,
    signIn,
    activity,
  ] = await Promise.all([
    db
      .select({ task: tasks, repo: runRepos.fullName })
      .from(tasks)
      .innerJoin(runRepos, eq(runRepos.id, tasks.runRepoId))
      .where(eq(tasks.runId, run.id))
      .orderBy(asc(tasks.seq)),
    db
      .select({ taskId: taskDeps.taskId, dependsOnId: taskDeps.dependsOnId })
      .from(taskDeps)
      .innerJoin(tasks, eq(tasks.id, taskDeps.taskId))
      .where(eq(tasks.runId, run.id)),
    db
      .select({
        id: questions.id,
        kind: questions.kind,
        escalatedTaskId: escalations.taskId,
      })
      .from(questions)
      .leftJoin(escalations, eq(escalations.id, questions.escalationId))
      .where(and(eq(questions.runId, run.id), eq(questions.status, 'open')))
      .orderBy(asc(questions.createdAt), asc(questions.id)),
    db
      .select({
        decision: decisions,
        taskId: escalations.taskId,
        reason: escalations.reason,
        prompt: questions.prompt,
      })
      .from(decisions)
      .leftJoin(escalations, eq(escalations.id, decisions.escalationId))
      .leftJoin(questions, eq(questions.id, decisions.questionId))
      .where(eq(decisions.runId, run.id))
      .orderBy(asc(decisions.createdAt), asc(decisions.id)),
    db
      .select()
      .from(escalations)
      .where(
        and(
          eq(escalations.runId, run.id),
          inArray(escalations.status, ['reviewing', 'asked_user']),
        ),
      )
      .orderBy(asc(escalations.createdAt), asc(escalations.id)),
    signInView(db, run),
    activityView(db, run.id),
  ]);
  const taskRows = isLive(run.status)
    ? savedTasks
    : savedTasks.map(({ task, repo }) => ({ task: cutOff(task, run.endedAt), repo }));
  const sliceList = await sliceViews(
    db,
    run.id,
    deps.config.SLICE_SANDBOXES_PER_RUN,
    taskRows.map((t) => t.task),
  );
  const position =
    run.status === 'queued' ? await queuePosition(db, run.id) : null;
  const blocks =
    openQs.length === 0
      ? []
      : await db
          .select()
          .from(questionBlocks)
          .where(
            inArray(
              questionBlocks.questionId,
              openQs.map((q) => q.id),
            ),
          );

  const byId = new Map(taskRows.map((t) => [t.task.id, t.task]));
  const seqOf = (id: string | null | undefined) =>
    id ? (byId.get(id)?.seq ?? null) : null;
  const blocked = blockedTaskIds(
    taskRows.map(({ task }) => ({
      id: task.id,
      seq: task.seq,
      state: task.state,
    })),
    depRows,
    blocks.map((b) => ({
      taskId: b.taskId,
      escalatedTaskId:
        openQs.find((q) => q.id === b.questionId)?.escalatedTaskId ?? null,
    })),
  );

  const taskViews: TaskView[] = taskRows.map(({ task, repo }) => {
    const depIds = depRows
      .filter((d) => d.taskId === task.id)
      .map((d) => d.dependsOnId);
    const b = blocked.get(task.id);
    return {
      id: toApiId('task', task.id),
      seq: task.seq,
      engineTaskId: task.engineTaskId,
      title: task.title,
      repo,
      state: task.state,
      blocked: Boolean(b),
      waitingOnSeq: b?.waitingOn ?? null,
      deps: depIds
        .map((id) => seqOf(id))
        .filter((s): s is number => s !== null)
        .sort((a, b) => a - b),
      activity: task.activity,
      step: task.step,
      summary: task.summary,
      linesAdded: task.linesAdded,
      linesDeleted: task.linesDeleted,
      startedAt: iso(task.startedAt),
      finishedAt: iso(task.finishedAt),
      failureCause: task.failureCause,
    };
  });

  const decided: DecisionView[] = decisionRows.map(
    ({ decision, taskId, reason, prompt }) => ({
      id: toApiId('dec', decision.id),
      taskSeq: seqOf(taskId),
      question: reason ?? prompt ?? decision.summary,
      outcome: decision.summary,
      by: decision.decidedBy,
      decidedBy: decision.decidedBy,
      action: decision.action,
      summary: decision.summary,
      reasoning: decision.reasoning,
      createdAt: decision.createdAt.toISOString(),
    }),
  );
  const stillOpen: DecisionView[] = openEscalations.map((e) => ({
    id: toApiId('esc', e.id),
    taskSeq: seqOf(e.taskId),
    question: e.reason,
    outcome:
      e.status === 'asked_user'
        ? 'Waiting for your answer'
        : 'The arbiter is reviewing it',
    by: 'open',
    decidedBy: null,
    action: null,
    summary: e.reason,
    reasoning: '',
    createdAt: e.createdAt.toISOString(),
  }));
  const decisionViews = [...decided, ...stillOpen].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  );

  return {
    ...summary!,
    prdPath: run.prdPath,
    autonomy: run.autonomy,
    taskApproval: run.taskApproval,
    slicePrs: run.slicePrs,
    prSize: run.prSize,
    accessMode: run.accessMode,
    // A continuation works on the first run's branch.
    branch: summary!.repos[0]?.headBranch ?? headBranchFor(run.id),
    signInUrl: run.signInUrl,
    signInExpiresAt: iso(run.signInExpiresAt),
    signIn,
    tasks: taskViews,
    decisions: decisionViews,
    openQuestionIds: openQs.map((q) => toApiId('q', q.id)),
    ...slicedRepoViews(
      run.id,
      summary!,
      sliceList,
      await pushedBranches(db, run.id),
    ),
    end: await endView(
      db,
      run,
      summary!.refunded,
      taskRows.map((t) => t.task),
    ),
    activity,
    // A one-slice run's demo is its slice's (R13); a sliced run's are on its slices.
    demo: sliceList?.length === 1 ? (sliceList[0]!.demo ?? null) : null,
    testPlan: run.testPlan ?? null,
    // A one-slice run is a plain run: no slice wording in the API.
    slices: sliceList && sliceList.length > 1 ? sliceList : null,
    publishing: {
      blocked:
        run.githubBlockedAt !== null || run.status === 'waiting_for_github',
      holdUntil: iso(run.githubHoldUntil),
      reason: run.githubHoldReason ?? null,
      repo: run.githubHoldRepo ?? null,
      retrying: (sliceList ?? []).some((s) =>
        s.prs.some((p) => p.publishState === 'retrying'),
      ),
    },
    resumableUntil: resumableUntil(
      run,
      await resumeSlices(db, run.id),
      deps.clock.now(),
    ),
    waitingForAiSince: iso(run.waitingForAiSince),
    aiResetsAt: iso(futureAiResetsAt(run.aiResetsAt, deps.clock.now())),
    queuePosition: position,
  };
}

const CUT_OFF_STATES = new Set(['running', 'validating', 'merging', 'escalated']);
export const CUT_OFF_CAUSE = 'The run stopped before this task was done.';

/**
 * An ended run works on nothing: a task its end cut off reads as `not_done`, with why. The row keeps
 * its state (a run that stops with nothing merged leaves it), and a resume starts the task again.
 */
function cutOff(
  task: typeof tasks.$inferSelect,
  endedAt: Date | null,
): typeof tasks.$inferSelect {
  if (!CUT_OFF_STATES.has(task.state)) return task;
  return {
    ...task,
    state: 'not_done',
    activity: null,
    finishedAt: endedAt,
    failureCause: task.failureCause ?? CUT_OFF_CAUSE,
  };
}

/**
 * A sliced run's slices for the run page (stacked-slices PRD §7.8), in `seq` order: each with
 * its task numbers, its PR per repo it touches (in the run's repo order), its demo and its engine
 * graphs. The reason a slice failed or was skipped is kept on its `slice_repos` rows.
 */
async function sliceViews(
  db: Db | Tx,
  runId: string,
  sliceCap: number,
  taskRows: Array<Pick<typeof tasks.$inferSelect, 'seq' | 'sliceId'>>,
): Promise<SliceView[]> {
  const [sliceRows, repoRows, waiting] = await Promise.all([
    db
      .select()
      .from(slices)
      .where(eq(slices.runId, runId))
      .orderBy(asc(slices.seq)),
    db
      .select({
        sliceId: sliceRepos.sliceId,
        repo: runRepos.fullName,
        number: sliceRepos.prNumber,
        url: sliceRepos.prUrl,
        state: sliceRepos.prState,
        engineGraph: sliceRepos.engineGraph,
        reviewers: runRepos.reviewers,
        reviewResults: sliceRepos.reviewResults,
        reason: sliceRepos.notDoneReason,
        publishState: sliceRepos.publishState,
        publishError: sliceRepos.publishError,
      })
      .from(sliceRepos)
      .innerJoin(slices, eq(slices.id, sliceRepos.sliceId))
      .innerJoin(runRepos, eq(runRepos.id, sliceRepos.runRepoId))
      .where(eq(slices.runId, runId))
      .orderBy(asc(runRepos.position)),
    slicesWaitingForSandbox(db, runId, sliceCap),
  ]);
  const seqOf = new Map(sliceRows.map((s) => [s.id, s.seq]));
  return sliceRows.map((s) => {
    const own = repoRows.filter((r) => r.sliceId === s.id);
    const reason = own.find((r) => r.reason)?.reason;
    return {
      seq: s.seq,
      title: s.title,
      summary: s.summary,
      parentSeq: s.parentSliceId ? (seqOf.get(s.parentSliceId) ?? null) : null,
      state: s.state,
      ...(reason ? { reason } : {}),
      failureReason: s.failureReason,
      tasks: taskRows
        .filter((t) => t.sliceId === s.id)
        .map((t) => t.seq)
        .sort((a, b) => a - b),
      prs: own.map((r) => ({
        repo: r.repo,
        number: r.url ? r.number : null,
        url: r.url,
        state: r.url ? r.state : null,
        publishState: r.publishState,
        publishError: r.publishError,
      })),
      demo: s.demo ?? null,
      waitingForSandbox: waiting.has(s.id),
      engineGraphs: own
        .filter((r) => r.engineGraph)
        .map((r) => ({
          repo: r.repo,
          graph: r.engineGraph!,
          reviewers: runReviewers(r.reviewers),
          reviewResults: r.reviewResults ?? null,
        })),
    };
  });
}

/** The least advanced first: a slice's publish state is the first one any of its repos is in. */
const PUBLISH_ORDER: PublishState[] = [
  'failed',
  'waiting_for_github',
  'retrying',
  'pending',
  'published',
];

/** Where publishing a slice stands over its repos, null when none has a state yet. */
export function slicePublishState(
  prs: Array<{ publishState: PublishState | null }>,
): PublishState | null {
  const states = new Set(prs.map((p) => p.publishState));
  return PUBLISH_ORDER.find((s) => states.has(s)) ?? null;
}

interface SandboxRow {
  job: 'main' | 'slice' | 'demo';
  state: string;
  restarts: number;
  sliceSeq: number | null;
}

/**
 * A slice's sandbox for the agent: its newest live one (its slice or demo sandbox), else its
 * newest slice sandbox (the one that built it), else its newest one, else null.
 */
function sliceSandbox(
  rows: SandboxRow[],
  seq: number,
): SliceSummaryView['sandbox'] {
  // `rows` is oldest first.
  const own = rows.filter(
    (r): r is SandboxRow & { job: 'slice' | 'demo' } =>
      r.sliceSeq === seq && r.job !== 'main',
  );
  const live = own.filter((r) => r.state !== 'lost' && r.state !== 'destroyed');
  const pick =
    live.at(-1) ?? own.filter((r) => r.job === 'slice').at(-1) ?? own.at(-1);
  return pick
    ? { job: pick.job, state: pick.state, restarts: pick.restarts }
    : null;
}

/** The coding agent's slices: no tasks, demos or graphs; with publishing and the sandbox. */
const sliceSummaries = (
  list: SliceView[] | null,
  sandboxRows: SandboxRow[],
): SliceSummaryView[] | null =>
  list?.map(({ seq, title, summary, parentSeq, state, prs }) => ({
    seq,
    title,
    summary,
    parentSeq,
    state,
    // Each PR keeps its own `publishState` and `publishError`.
    prs,
    publishState: slicePublishState(prs),
    sandbox: sliceSandbox(sandboxRows, seq),
  })) ?? null;

/** The type of the run events behind the Activity feed (`appendProgress`). */
export const PROGRESS_EVENT = 'run.progress';

/** Adds a line to the run's Activity feed. */
export async function appendProgress(
  tx: Tx,
  runId: string,
  message: string,
): Promise<void> {
  await appendRunEvent(tx, { runId, type: PROGRESS_EVENT, data: { message } });
}

/** How an ended run ended (`RunDetail.end`), null while it's active. */
async function endView(
  db: Db | Tx,
  run: RunRow,
  refunded: boolean,
  taskRows: { id: string; seq: number; state: string }[],
): Promise<RunEndView | null> {
  if (isLive(run.status)) return null;
  const droppedTasks = taskRows.filter((t) => t.state === 'dropped');
  const blockers =
    droppedTasks.length === 0
      ? []
      : await db
          .select({
            taskId: questionBlocks.taskId,
            questionId: questionBlocks.questionId,
          })
          .from(questionBlocks)
          .innerJoin(questions, eq(questions.id, questionBlocks.questionId))
          .where(
            and(
              inArray(
                questionBlocks.taskId,
                droppedTasks.map((t) => t.id),
              ),
              eq(questions.status, 'expired'),
            ),
          );
  return {
    status: run.status as RunEndView['status'],
    reason: run.endReason,
    kind: run.endKind,
    cause: run.endCause,
    detail: run.endDetail,
    refunded,
    notDone: taskRows.filter((t) => t.state === 'not_done').map((t) => t.seq),
    dropped: droppedTasks.map((t) => {
      const q = blockers.find((b) => b.taskId === t.id);
      return { seq: t.seq, questionId: q ? toApiId('q', q.questionId) : null };
    }),
  };
}

/** One PR per run repo, `pending` until it's opened. */
/**
 * A run's `repos` and `prs` for its detail and `get_run_status`. A sliced run reports one PR
 * per non-skipped slice per repo it touches (slice order, then repo order) and its branches in
 * `sliceBranches`; an unsliced run keeps one PR and one branch per repo.
 */
function slicedRepoViews(
  runId: string,
  s: RunSummary,
  sliceList: SliceView[] | null,
  /** The branch each slice repo was pushed to (`<seq>:<repo>`), when it moved to `<branch>-<n>`. */
  pushed: Map<string, string> = new Map(),
): { repos: RunSummary['repos']; prs: PrView[] } {
  // Before the planner has made slices there is nothing sliced to report yet.
  if (!sliceList?.length) return { repos: s.repos, prs: prViews(s) };
  const live = sliceList.filter((sl) => sl.state !== 'skipped');
  const branch = (seq: number, repo?: string) =>
    (repo !== undefined ? pushed.get(`${seq}:${repo}`) : undefined) ??
    (sliceList.length === 1
      ? headBranchFor(runId)
      : `${headBranchFor(runId)}-s${seq}`);
  if (sliceList.length === 1) {
    const only = sliceList[0]!;
    const seq = only.seq;
    // The runner stores every graph on its slice, so a plain run's repos show their slice's graph
    // (its validate, reviewers, fixer… nodes); without it the page draws only the tasks.
    const entryOf = (repo: string) =>
      only.engineGraphs.find((g) => g.repo === repo);
    return {
      repos: s.repos.map((r) => ({
        ...r,
        headBranch: branch(seq, r.fullName),
        engineGraph: entryOf(r.fullName)?.graph ?? r.engineGraph,
        reviewResults: (() => {
          const entry = entryOf(r.fullName);
          return entry ? entry.reviewResults : r.reviewResults;
        })(),
      })),
      prs: live.flatMap((sl) =>
        sl.prs.map((p) => ({
          repo: p.repo,
          number: p.number,
          url: p.url,
          state: p.url && p.state ? p.state : ('pending' as const),
          headBranch: branch(sl.seq, p.repo),
          publishState: p.publishState,
        })),
      ),
    };
  }
  return {
    repos: s.repos.map((r) => ({
      ...r,
      headBranch: null,
      sliceBranches: live
        .filter((sl) => sl.prs.some((p) => p.repo === r.fullName))
        .map((sl) => ({
          sliceSeq: sl.seq,
          headBranch: branch(sl.seq, r.fullName),
        })),
    })),
    prs: live.flatMap((sl) =>
      sl.prs.map((p) => ({
        repo: p.repo,
        number: p.number,
        url: p.url,
        state: p.url && p.state ? p.state : ('pending' as const),
        sliceSeq: sl.seq,
        headBranch: branch(sl.seq, p.repo),
        publishState: p.publishState,
      })),
    ),
  };
}

/**
 * The branches publishing moved to because someone else pushed to the usual one, or its PR ended
 * (`slice_repos.head_branch` with `replaced_branch` set), by `<seq>:<repo>`.
 */
async function pushedBranches(
  db: Db | Tx,
  runId: string,
): Promise<Map<string, string>> {
  const rows = await db
    .select({
      seq: slices.seq,
      repo: runRepos.fullName,
      headBranch: sliceRepos.headBranch,
    })
    .from(sliceRepos)
    .innerJoin(slices, eq(slices.id, sliceRepos.sliceId))
    .innerJoin(runRepos, eq(runRepos.id, sliceRepos.runRepoId))
    .where(and(eq(slices.runId, runId), isNotNull(sliceRepos.replacedBranch)));
  return new Map(rows.map((r) => [`${r.seq}:${r.repo}`, r.headBranch]));
}

function prViews(s: RunSummary): PrView[] {
  return s.repos.map((r) => ({
    repo: r.fullName,
    number: r.prNumber,
    url: r.prUrl,
    state: r.prUrl && r.prState ? r.prState : 'pending',
  }));
}

/** The user's runs, newest first, at most `limit` (100). */
export async function listRuns(
  deps: ViewDeps,
  userId: string,
  filter: RunsFilter = 'all',
  limit = 100,
): Promise<RunSummary[]> {
  const conds = [eq(runs.userId, userId)];
  const hasOpenQuestion = sql`exists (select 1 from ${questions} where ${questions.runId} = ${runs.id} and ${questions.status} = 'open')`;
  if (filter === 'active')
    conds.push(inArray(runs.status, [...ACTIVE_RUN_STATUSES]));
  if (filter === 'finished')
    conds.push(inArray(runs.status, [...ENDED_RUN_STATUSES]));
  if (filter === 'needs')
    conds.push(
      notInArray(runs.status, [...ENDED_RUN_STATUSES]),
      or(hasOpenQuestion, eq(runs.status, 'waiting_for_github'))!,
    );
  const rows = await deps.db
    .select()
    .from(runs)
    .where(and(...conds))
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(Math.min(Math.max(limit, 1), 100));
  return summarize(deps, deps.db, rows);
}

/* ---------------- The coding agent's view ---------------- */

export const GITHUB_HOLD_AGENT_MESSAGE =
  "GitHub access was revoked, so the pull requests couldn't be opened. Ask the user to reconnect GitHub in Settings; the PRs then open by themselves.";

/** A run that waits because we lost access to one of its repos (`repo_access_lost`): reconnecting GitHub doesn't give it back. */
const repoLostAgentMessage = (
  run: Pick<RunRow, 'githubHoldRepo' | 'githubHoldUntil'>,
  url: string,
): string =>
  `We lost access to ${run.githubHoldRepo ?? "one of the run's repos"} on GitHub, so the run waits. ` +
  `Ask the user to restore the access (the repo must exist and their GitHub account must be able to push to it)` +
  (run.githubHoldUntil ? ` by ${run.githubHoldUntil.toISOString()}` : '') +
  `, then to choose Try again at ${url}. The run then goes on. Reconnecting GitHub in Settings isn't enough.`;

function agentMessage(
  run: RunRow,
  s: RunSummary,
  position: number | null,
  prs: PrView[],
): string {
  if (run.status === 'waiting_for_github')
    return run.githubHoldReason === 'repo_access_lost'
      ? repoLostAgentMessage(run, s.url)
      : GITHUB_HOLD_AGENT_MESSAGE;
  if (run.status === 'queued') {
    const ahead = position === null ? null : position - 1;
    return (
      `The run is queued, waiting for a free sandbox` +
      (ahead === null ? '' : `: ${ahead} ahead of it`) +
      `. No working time counts while it waits. Call get_run_status with runId "${s.id}" again later, or follow it at ${s.url}.`
    );
  }
  if (!isActive(run.status)) {
    if (run.endDetail) return run.endDetail;
    const urls = prs.flatMap((p) => p.url ?? []);
    if (run.status === 'done' || run.status === 'partial') {
      return urls.length > 0
        ? `The run ended. Pull requests: ${urls.join(', ')}.`
        : 'The run ended.';
    }
    return `The run ended (${RUN_PHASE_LABELS[run.status].toLowerCase()}).`;
  }
  if (run.status === 'starting' && run.accessMode === 'subscription') {
    return `The run is starting. A ${PROVIDER_LABELS[run.provider]} sign-in link will be ready within a minute: call get_run_status with runId "${s.id}" again to get it.`;
  }
  if (run.status === 'signing_in' && run.provider === 'codex') {
    const deadline = run.signInExpiresAt
      ? ` The sign-in must be done by ${run.signInExpiresAt.toISOString()}, or the run is cancelled and refunded.`
      : '';
    return run.signInUrl && run.signInUserCode
      ? `Show the user this link and ask them to sign in with their ChatGPT account and enter the code ${run.signInUserCode}: ${run.signInUrl}. ` +
          `The run continues by itself once they've signed in. There is nothing to send back: don't call submit_sign_in_code.` +
          deadline
      : `The Codex sign-in link is being prepared. Call get_run_status with runId "${s.id}" again in a few seconds.`;
  }
  if (run.status === 'signing_in') {
    return run.signInUrl
      ? `Show the user this link and ask them to sign in to their ${PROVIDER_LABELS[run.provider]} subscription: ${run.signInUrl}. ` +
          `The sign-in page gives them a code: ask them to paste it to you, then call submit_sign_in_code with runId "${s.id}" and the code.` +
          (run.signInExpiresAt
            ? ` The sign-in must be done by ${run.signInExpiresAt.toISOString()}, or the run is cancelled and refunded.`
            : '')
      : `The ${PROVIDER_LABELS[run.provider]} sign-in link is being prepared. Call get_run_status with runId "${s.id}" again in a few seconds.`;
  }
  if (run.waitingForAiSince)
    return run.aiResetsAt
      ? `Waiting for the AI provider, usage resets at ${run.aiResetsAt.toISOString()}`
      : 'Waiting for the AI provider';
  if (s.needsInput) return `The run needs your input. Answer at ${s.url}.`;
  if (run.status === 'waiting_for_you')
    // Answered (an open question, the approval too, is `needsInput`): the sandbox is resuming.
    return `The answer is in and the run is about to go on. Follow it at ${s.url}.`;
  if (s.paused) return `Compute is paused. Follow the run at ${s.url}.`;
  return `${RUN_PHASE_LABELS[run.status]}. Follow the run at ${s.url}.`;
}

function forAgent(
  run: RunRow,
  summary: RunSummary,
  message?: string,
  openQuestions: QuestionView[] = [],
  signIn: SignInView | null = null,
  position: number | null = null,
  /** The run's PRs: one per slice and repo on a sliced run, which has none on its repos. */
  prs: PrView[] = prViews(summary),
): RunStatusForAgent {
  const n = openQuestions.length;
  const questionsMessage =
    n > 0 && isActive(run.status) && run.status !== 'signing_in'
      ? `${n} ${n === 1 ? 'question needs' : 'questions need'} an answer. Answer with answer_questions, or open ${openQuestions[0]!.url}.`
      : undefined;
  return {
    ...summary,
    phase: RUN_PHASE_LABELS[run.status],
    signInUrl: run.signInUrl,
    signIn,
    openQuestions,
    message: message ?? questionsMessage ?? agentMessage(run, summary, position, prs),
    slicePrs: run.slicePrs,
    prSize: run.prSize,
    // `get_run_status` sets it from the run detail; a run just started can't be resumed.
    resumableUntil: null,
    queuePosition: position,
  };
}

export async function getRunStatusForAgent(
  deps: ViewDeps,
  userId: string,
  apiId: string,
): Promise<RunStatusForAgent> {
  const run = await getOwnedRun(deps.db, userId, apiId);
  const [[plain], open, signIn, detail] = await Promise.all([
    summarize(deps, deps.db, [run]),
    openQuestionViews(deps, run.id),
    signInView(deps.db, run),
    getRunDetail(deps, userId, apiId),
  ]);
  // The run's limit is what the balance still allows now plus what this run has used.
  const balance = await balanceOf(deps.db, userId, deps.clock.now());
  const summary = {
    ...plain!,
    compute: {
      ...plain!.compute,
      limitMs: Math.max(0, balance.leftMs) + plain!.compute.usedMs,
    },
    repos: detail.repos,
  };
  const sandboxRows: SandboxRow[] = await deps.db
    .select({
      job: sandboxes.job,
      state: sandboxes.status,
      restarts: sandboxes.restarts,
      sliceSeq: slices.seq,
    })
    .from(sandboxes)
    .leftJoin(slices, eq(slices.id, sandboxes.sliceId))
    .where(eq(sandboxes.runId, run.id))
    .orderBy(asc(sandboxes.createdAt));
  return {
    // The reset only while it is ahead (as the run page shows it).
    ...forAgent(
      { ...run, aiResetsAt: detail.aiResetsAt ? new Date(detail.aiResetsAt) : null },
      summary,
      undefined,
      open,
      signIn,
      detail.queuePosition,
      detail.prs,
    ),
    tasks: detail.tasks,
    decisions: detail.decisions,
    prs: detail.prs,
    statusLabel: RUN_STATUS_LABELS[run.status],
    end: detail.end,
    slices: sliceSummaries(detail.slices, sandboxRows),
    publishing: detail.publishing,
    baselineFailures: detail.repos.flatMap((r) =>
      r.baselineFailures?.length
        ? [{ repo: r.fullName, tests: r.baselineFailures.map((f) => f.name) }]
        : [],
    ),
    // Only the live ones: a replaced or finished sandbox is history, not part of the run now.
    sandboxes: sandboxRows
      .filter((s) => s.state !== 'destroyed' && s.state !== 'lost')
      .map((s) => ({
        job: s.job,
        sliceSeq: s.sliceSeq ?? null,
        state: s.state,
      })),
    waitingForAiSince: detail.waitingForAiSince,
    aiResetsAt: detail.aiResetsAt,
    resumableUntil: detail.resumableUntil,
  };
}

/** What `start_run` answers: the run and the next step. */
export async function startRunForAgent(
  deps: Deps,
  user: UserRow,
  input: StartRunInput,
): Promise<RunStatusForAgent> {
  const { run } = await startRun(deps, user, input, { prdPrecheck: true });
  const [row] = await deps.db
    .select()
    .from(runs)
    .where(eq(runs.id, fromApiId('run', run.id)))
    .limit(1);
  const message =
    row!.status !== 'starting'
      ? undefined
      : row!.accessMode === 'api_key'
        ? `Run started with ${PROVIDER_LABELS[row!.provider]}. Follow it at ${run.url}.`
        : `Run started with ${PROVIDER_LABELS[row!.provider]}. A ${PROVIDER_LABELS[row!.provider]} sign-in link will be ready within a minute: call get_run_status with runId "${run.id}" to get it.`;
  const position =
    row!.status === 'queued' ? await queuePosition(deps.db, row!.id) : null;
  return forAgent(row!, run, message, [], null, position);
}

/* ---------------- Start ---------------- */

export const headBranchFor = (runId: string) => `gx/${toApiId('run', runId)}`;

/** A start refused because the plan's active runs are all in use (PRD 7.1). */
const activeRunLimit = (plan: string, limit: number, activeIds: string[]) => {
  const ids = activeIds.map((id) => toApiId('run', id));
  const which =
    limit === 1
      ? `Run ${ids[0]} is still active, and the ${planLabel(plan)} plan allows 1 active run.`
      : `You have ${ids.length} active runs, the ${planLabel(plan)} plan's limit.`;
  return new AppError(
    409,
    'active_run_limit',
    `${which} Cancel one or wait for one to end before starting another.`,
    { runId: ids[0], runIds: ids, activeRuns: limit },
  );
};

function pgError(err: unknown): { code?: string; constraint?: string } {
  const e = err as {
    code?: string;
    constraint?: string;
    cause?: { code?: string; constraint?: string };
  };
  if (e?.code) return e;
  return e?.cause ?? {};
}

async function findByIdempotencyKey(
  db: Db | Tx,
  userId: string,
  key: string,
): Promise<RunRow | undefined> {
  const [row] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.userId, userId), eq(runs.idempotencyKey, key)))
    .limit(1);
  return row;
}

/** The user's active runs' ids, oldest first. */
async function findActiveRunIds(
  db: Db | Tx,
  userId: string,
): Promise<string[]> {
  const rows = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.userId, userId),
        inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
      ),
    )
    .orderBy(asc(runs.createdAt), asc(runs.id));
  return rows.map((r) => r.id);
}

/**
 * The start checks that need the locked user row (PRD 6.2, 7.1): the hour balance (none left,
 * or under an hour without `acceptLowHours`; skipped on the `internal` plan), then the plan's active runs. Call it inside
 * the start's transaction, after `select … for update` on the user: the lock serializes a user's
 * starts, so the checks can't race. `startRun` uses it.
 */
export async function checkStartInTx(
  tx: Tx,
  user: Pick<UserRow, 'id' | 'plan' | 'timezone'>,
  limits: PlanLimits,
  now: Date,
  /** `tool`: the MCP tool to call again in the `low_hours` message (`resume_run` from a resume). */
  opts: { acceptLowHours?: boolean; tool?: 'start_run' | 'resume_run' } = {},
): Promise<void> {
  // The plan read now: an operator may have changed it since the request was authenticated.
  const [live] = await tx
    .select({ plan: users.plan })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);
  const plan = live?.plan ?? user.plan;
  if (plan !== 'internal') {
    const balance = await balanceOf(tx, user.id, now);
    if (balance.leftMs <= 0) {
      throw new AppError(
        429,
        'no_hours',
        balance.trial === 'none'
          ? 'Connect GitHub to get your 10 free working hours.'
          : `You have no working hours left. Need more hours? Email ${CONTACT_EMAIL}.`,
        { leftMs: 0, contactEmail: CONTACT_EMAIL, trial: balance.trial },
      );
    }
    if (balance.leftMs < LOW_BALANCE_MS && !opts.acceptLowHours) {
      const active = await tx
        .select({
          id: runs.id,
          title: runs.title,
          countingSince: runs.computeCountingSince,
        })
        .from(runs)
        .where(
          and(
            eq(runs.userId, user.id),
            inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
          ),
        )
        .orderBy(asc(runs.createdAt), asc(runs.id));
      throw new AppError(
        409,
        'low_hours',
        `You have ${formatCompute(balance.leftMs)} of working time left. If it runs out, the run saves its work and stops, and you can resume it when you have more hours. Ask the user, and if they want to go ahead call ${opts.tool ?? 'start_run'} again with acceptLowHours: true.`,
        {
          leftMs: balance.leftMs,
          activeRuns: active.map((r) => ({
            runId: toApiId('run', r.id),
            title: r.title,
            counting: r.countingSince !== null,
          })),
        },
      );
    }
  }
  const active = await findActiveRunIds(tx, user.id);
  if (active.length >= limits.activeRuns)
    throw activeRunLimit(user.plan, limits.activeRuns, active);
}

/**
 * After a start or a resume refused with `no_hours` (`checkStartInTx`): the `no_balance`
 * notification, in its own transaction (the refusal rolled back the caller's).
 */
export async function notifyIfNoHours(
  deps: Deps,
  user: UserRow,
  err: unknown,
): Promise<void> {
  if (!(err instanceof AppError) || err.code !== 'no_hours') return;
  await withTx(deps.db, (tx) => notifyNoBalance(tx, deps, user.id));
}

/**
 * Runs a start's transaction `fn` and maps what it can throw to the start errors: the daily
 * limit (with its notification), a lost race on the idempotency key (the first run, through
 * `onExisting`). A user's starts are serialized by the lock on the user row. `startRun` uses it.
 */
export async function withStartErrors<T>(
  deps: Deps,
  user: UserRow,
  limits: PlanLimits,
  idempotencyKey: string | undefined,
  now: Date,
  fn: () => Promise<T>,
  onExisting: (run: RunRow) => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    await notifyIfNoHours(deps, user, err);
    const pg = pgError(err);
    if (
      pg.code === '23505' &&
      pg.constraint === 'runs_user_idempotency_key_unique' &&
      idempotencyKey
    ) {
      const existing = await findByIdempotencyKey(
        deps.db,
        user.id,
        idempotencyKey,
      );
      if (existing) return onExisting(existing);
    }
    throw err;
  }
}

export { findByIdempotencyKey };

/** The engine reviewers file of each repo (null: no rows), checked; the first invalid one refuses the run. */
async function snapshotReviewers(
  deps: Deps,
  repoList: { repoId: string; fullName: string }[],
) {
  const rows = await deps.db
    .select()
    .from(repoReviewers)
    .where(
      inArray(
        repoReviewers.repoId,
        repoList.map((r) => r.repoId),
      ),
    )
    .orderBy(asc(repoReviewers.createdAt));
  const out = new Map<string, ReturnType<typeof buildReviewersFile>>();
  for (const r of repoList) {
    const file = buildReviewersFile(rows.filter((x) => x.repoId === r.repoId));
    if (file) {
      const reason = checkReviewersFile(file);
      if (reason)
        throw new AppError(
          422,
          'reviewers_invalid',
          `Reviewer settings for ${r.fullName} need fixing: ${reason}`,
          { href: `/settings/repos/${r.fullName}#reviewers` },
        );
    }
    out.set(r.repoId, file);
  }
  return out;
}

/**
 * Starts a run: the checks, then one transaction that writes the run, its repos, a `run.created` event and the `create_sandbox` job. A retry with the same
 * `idempotencyKey` returns the first run with `created: false`.
 */
export async function startRun(
  deps: Deps,
  user: UserRow,
  input: StartRunInput,
  opts: { prdPrecheck?: boolean } = {},
): Promise<{ run: RunSummary; created: boolean }> {
  const checked = await checkStart(deps, user, input);
  // Before the transaction: a refused PRD writes no run and no charge (PRD §7.3 stage 1).
  if (opts.prdPrecheck)
    await precheckPrd(
      deps,
      user,
      input.prd,
      checked.repos.map((r) => r.repoId),
    );
  // Before the transaction: a repo whose reviewers the engine rejects writes no run and no charge.
  const reviewers = await snapshotReviewers(deps, checked.repos);
  const now = deps.clock.now();

  return withStartErrors(
    deps,
    user,
    checked.limits,
    input.idempotencyKey,
    now,
    () =>
      withTx(deps.db, async (tx) => {
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, user.id))
          .for('update');

        if (input.idempotencyKey) {
          const existing = await findByIdempotencyKey(
            tx,
            user.id,
            input.idempotencyKey,
          );
          if (existing)
            return {
              run: (await summarize(deps, tx, [existing]))[0]!,
              created: false,
            };
        }

        await checkStartInTx(tx, user, checked.limits, now, {
          acceptLowHours: input.acceptLowHours,
        });

        const [run] = await tx
          .insert(runs)
          .values({
            userId: user.id,
            title: checked.title,
            prdText: input.prd,
            prdPath: input.prdPath ?? null,
            provider: checked.provider,
            accessMode: checked.accessMode,
            autonomy: checked.autonomy,
            taskApproval: checked.taskApproval,
            slicePrs: checked.slicePrs,
            prSize: checked.prSize,
            strongModel: checked.models.strong,
            lightModel: checked.models.light,
            limits: checked.limits,
            status: 'starting',
            idempotencyKey: input.idempotencyKey ?? null,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        const runId = run!.id;

        await tx.insert(runRepos).values(
          checked.repos.map((r, position) => ({
            reviewers: reviewers.get(r.repoId) ?? null,
            runId,
            repoId: r.repoId,
            githubRepoId: r.githubRepoId,
            fullName: r.fullName,
            position,
            baseBranch: r.baseBranch,
            baseSha: r.baseSha,
            headBranch: headBranchFor(runId),
          })),
        );

        // Over the cap the run is `queued` (R5), its request waiting for a slot: no step clock
        // until its grant moves it to `starting`.
        const { admitted } = await requestSandbox(
          tx,
          deps,
          'new_run',
          { runId, generation: 1 },
          { jobKey: `create_sandbox:${runId}:1` },
        );
        let created = run!;
        if (!admitted) {
          [created] = await tx
            .update(runs)
            .set({ status: 'queued', stepStartedAt: null })
            .where(eq(runs.id, runId))
            .returning();
        }
        await appendRunEvent(tx, {
          runId,
          type: 'run.created',
          data: { status: created!.status },
        });

        deps.logger.info(
          { runId, userId: user.id, repos: checked.repos.length, status: created!.status },
          'run started',
        );
        return { run: (await summarize(deps, tx, [created!]))[0]!, created: true };
      }),
    async (existing) => ({
      run: (await summarize(deps, deps.db, [existing]))[0]!,
      created: false,
    }),
  );
}
