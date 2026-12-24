import {
  METRICS_SCHEMA_VERSION,
  type AgentCallMetrics,
  type ChangedFile,
  type Decider,
  type RunMetrics,
  type TaskState,
  type TestPlanCaseResult,
  type TokenTotals,
} from '@graph-execution-cloud/contracts';
import {
  agentCalls,
  decisions,
  escalations,
  questionBlocks,
  questions,
  runEvents,
  runMerges,
  runRepos,
  runs,
  sandboxes,
  sliceRepos,
  slices,
  taskAttempts,
  taskDeps,
  tasks,
  type Db,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { computeUsedMs } from '../runs/compute.js';
import { getOwnedRun } from '../runs/service.js';

/**
 * The run metrics for the evaluation harness (`docs/prd/eval-metrics.md` §5): raw facts about
 * what a run cost and did, read from the tables, never computed scores. Read-only; works on a
 * live run (the numbers only grow) and on a purged one (`purged: true`, empty lists).
 */

type RunRow = typeof runs.$inferSelect;
type Call = typeof agentCalls.$inferSelect;

const ENDED = new Set(['done', 'partial', 'cancelled', 'failed']);

/** What the engine (graph-execution 2.0.8) can't report without changes (§2.2). */
export const ENGINE_GAPS = [
  'The engine’s failure summarizer runs an agent whose output it never prints, so its tokens are not counted.',
  'Engine agent calls on Codex report no duration and no cost; Claude Code reports both.',
] as const;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const msBetween = (a: Date | null, b: Date | null) =>
  a && b ? Math.max(0, b.getTime() - a.getTime()) : null;

export function emptyTotals(): TokenTotals {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: null,
    durationMs: 0,
  };
}

/** The summed usage of `calls`; `costUsd` stays null until a call reports one. */
export function totalsOf(calls: Call[]): TokenTotals {
  const t = emptyTotals();
  for (const c of calls) {
    t.calls += 1;
    t.inputTokens += c.inputTokens;
    t.outputTokens += c.outputTokens;
    t.cacheReadTokens += c.cacheReadTokens;
    t.cacheWriteTokens += c.cacheWriteTokens;
    if (c.costUsd !== null) t.costUsd = (t.costUsd ?? 0) + c.costUsd;
    t.durationMs += c.durationMs ?? 0;
  }
  if (t.costUsd !== null) t.costUsd = Math.round(t.costUsd * 1e6) / 1e6;
  return t;
}

function groupTotals(calls: Call[], key: (c: Call) => string): Record<string, TokenTotals> {
  const groups = new Map<string, Call[]>();
  for (const c of calls) groups.set(key(c), [...(groups.get(key(c)) ?? []), c]);
  return Object.fromEntries(
    [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, totalsOf(v)]),
  );
}

/**
 * The run's stretches per status, from its `run.status` events (`moveRun` writes one per move).
 * The first stretch starts at the run's creation in the first move's `from`. An ended status is a
 * stretch only when the run moved on from it (a resume).
 */
export function stepTimes(
  run: Pick<RunRow, 'createdAt' | 'status'>,
  moves: { from: string | null; to: string; at: Date }[],
  now: Date,
): RunMetrics['time']['steps'] {
  const steps: RunMetrics['time']['steps'] = [];
  let status: string | null = moves[0]?.from ?? run.status;
  let since = run.createdAt;
  for (const m of moves) {
    if (status) {
      steps.push({
        status,
        startedAt: since.toISOString(),
        endedAt: m.at.toISOString(),
        ms: Math.max(0, m.at.getTime() - since.getTime()),
      });
    }
    status = m.to;
    since = m.at;
  }
  if (status && !ENDED.has(status))
    steps.push({
      status,
      startedAt: since.toISOString(),
      endedAt: null,
      ms: Math.max(0, now.getTime() - since.getTime()),
    });
  return steps;
}

export async function getRunMetrics(
  deps: Pick<Deps, 'db' | 'clock'>,
  userId: string,
  apiId: string,
): Promise<RunMetrics> {
  const run = await getOwnedRun(deps.db, userId, apiId);
  return buildRunMetrics(deps.db, run, deps.clock.now());
}

/** The metrics of `run` (its owner already checked). */
export async function buildRunMetrics(
  db: Db,
  run: RunRow,
  now: Date,
): Promise<RunMetrics> {
  const runId = run.id;
  const [
    repoRows,
    sliceRows,
    sliceRepoRows,
    taskRows,
    depRows,
    attemptRows,
    callRows,
    mergeRows,
    escalationRows,
    questionRows,
    blockRows,
    decisionRows,
    eventRows,
    sandboxRows,
  ] = await Promise.all([
    db.select().from(runRepos).where(eq(runRepos.runId, runId)).orderBy(asc(runRepos.position)),
    db.select().from(slices).where(eq(slices.runId, runId)).orderBy(asc(slices.seq)),
    db
      .select({ sr: sliceRepos, sliceId: slices.id })
      .from(sliceRepos)
      .innerJoin(slices, eq(slices.id, sliceRepos.sliceId))
      .where(eq(slices.runId, runId)),
    db.select().from(tasks).where(eq(tasks.runId, runId)).orderBy(asc(tasks.seq)),
    db
      .select({ taskId: taskDeps.taskId, dependsOnId: taskDeps.dependsOnId })
      .from(taskDeps)
      .innerJoin(tasks, eq(tasks.id, taskDeps.taskId))
      .where(eq(tasks.runId, runId)),
    db
      .select()
      .from(taskAttempts)
      .where(eq(taskAttempts.runId, runId))
      .orderBy(asc(taskAttempts.attempt)),
    db
      .select()
      .from(agentCalls)
      .where(eq(agentCalls.runId, runId))
      .orderBy(asc(agentCalls.finishedAt), asc(agentCalls.id)),
    db
      .select()
      .from(runMerges)
      .where(eq(runMerges.runId, runId))
      .orderBy(asc(runMerges.finishedAt), asc(runMerges.id)),
    db
      .select()
      .from(escalations)
      .where(eq(escalations.runId, runId))
      .orderBy(asc(escalations.createdAt)),
    db
      .select()
      .from(questions)
      .where(eq(questions.runId, runId))
      .orderBy(asc(questions.createdAt)),
    db
      .select({ questionId: questionBlocks.questionId, taskId: questionBlocks.taskId })
      .from(questionBlocks)
      .innerJoin(questions, eq(questions.id, questionBlocks.questionId))
      .where(eq(questions.runId, runId)),
    db
      .select()
      .from(decisions)
      .where(eq(decisions.runId, runId))
      .orderBy(asc(decisions.createdAt)),
    db
      .select({ type: runEvents.type, data: runEvents.data, createdAt: runEvents.createdAt })
      .from(runEvents)
      .where(
        and(
          eq(runEvents.runId, runId),
          inArray(runEvents.type, ['run.status', 'slice.state']),
        ),
      )
      .orderBy(asc(runEvents.id)),
    db
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.runId, runId))
      .orderBy(asc(sandboxes.createdAt)),
  ]);

  const repoName = new Map(repoRows.map((r) => [r.id, r.fullName]));
  const sliceSeqOf = new Map(sliceRows.map((s) => [s.id, s.seq]));
  const taskById = new Map(taskRows.map((t) => [t.id, t]));
  const taskSeqOf = (id: string | null) => (id ? (taskById.get(id)?.seq ?? null) : null);
  const sliceSeq = (id: string | null) => (id ? (sliceSeqOf.get(id) ?? null) : null);
  const repoOf = (id: string | null) => (id ? (repoName.get(id) ?? null) : null);

  /* ---- time ---- */
  const data = (e: { data: unknown }) => (e.data ?? {}) as Record<string, unknown>;
  const moves = eventRows
    .filter((e) => e.type === 'run.status' && typeof data(e).to === 'string')
    .map((e) => ({
      from: typeof data(e).from === 'string' ? (data(e).from as string) : null,
      to: data(e).to as string,
      at: e.createdAt,
    }));
  const steps = stepTimes(run, moves, now);
  const msByStatus: Record<string, number> = {};
  for (const s of steps) msByStatus[s.status] = (msByStatus[s.status] ?? 0) + s.ms;

  const sliceMoves = new Map<number, { to: string; at: Date }[]>();
  for (const e of eventRows) {
    const d = data(e);
    if (e.type !== 'slice.state' || typeof d.sliceSeq !== 'number' || typeof d.to !== 'string')
      continue;
    sliceMoves.set(d.sliceSeq, [...(sliceMoves.get(d.sliceSeq) ?? []), { to: d.to, at: e.createdAt }]);
  }
  const sliceSpan = (seq: number) => {
    const list = sliceMoves.get(seq) ?? [];
    const started = list.find((m) => m.to === 'running')?.at ?? null;
    const ended =
      [...list].reverse().find((m) => ['passed', 'failed', 'skipped'].includes(m.to))?.at ?? null;
    return { started, ended: ended && (!started || ended >= started) ? ended : null };
  };

  /* ---- tokens ---- */
  const callView = (c: Call): AgentCallMetrics => ({
    role: c.role,
    source: c.source,
    provider: c.provider,
    model: c.model,
    taskSeq: taskSeqOf(c.taskId),
    sliceSeq: sliceSeq(c.sliceId),
    repo: repoOf(c.runRepoId),
    inputTokens: c.inputTokens,
    outputTokens: c.outputTokens,
    cacheReadTokens: c.cacheReadTokens,
    cacheWriteTokens: c.cacheWriteTokens,
    costUsd: c.costUsd,
    durationMs: c.durationMs,
    turns: c.turns,
    ok: c.ok,
    finishedAt: c.finishedAt.toISOString(),
  });

  /* ---- slices ---- */
  const filesOf = (v: unknown): ChangedFile[] =>
    Array.isArray(v) ? (v as ChangedFile[]) : [];
  const slicesOut: RunMetrics['slices'] = sliceRows.map((s) => {
    const span = sliceSpan(s.seq);
    return {
      seq: s.seq,
      title: s.title,
      summary: s.summary,
      parentSeq: sliceSeq(s.parentSliceId),
      state: s.state,
      failureReason: s.failureReason,
      startedAt: iso(span.started),
      endedAt: iso(span.ended),
      ms: msBetween(span.started, span.ended),
      taskSeqs: taskRows.filter((t) => t.sliceId === s.id).map((t) => t.seq),
      tokens: totalsOf(callRows.filter((c) => c.sliceId === s.id)),
      repos: sliceRepoRows
        .filter((r) => r.sliceId === s.id)
        .map(({ sr }) => ({
          repo: repoOf(sr.runRepoId) ?? '',
          headBranch: sr.headBranch,
          baseRef: sr.baseRef,
          prUrl: sr.prUrl,
          prNumber: sr.prNumber,
          prState: sr.prState,
          headSha: sr.pushedSha,
          publishState: sr.publishState,
          files: sr.diffFiles ?? null,
          testCases: (sr.testCases as TestPlanCaseResult[] | null) ?? null,
        }))
        .sort((a, b) => a.repo.localeCompare(b.repo)),
    };
  });

  /* ---- tasks ---- */
  const attemptsOf = (taskId: string) => attemptRows.filter((a) => a.taskId === taskId);
  const tasksOut: RunMetrics['tasks'] = taskRows.map((t) => ({
    id: toApiId('task', t.id),
    seq: t.seq,
    engineTaskId: t.engineTaskId,
    title: t.title,
    sliceSeq: sliceSeq(t.sliceId),
    repo: repoOf(t.runRepoId) ?? '',
    dependsOn: depRows
      .filter((d) => d.taskId === t.id)
      .map((d) => taskSeqOf(d.dependsOnId))
      .filter((n): n is number => n !== null)
      .sort((a, b) => a - b),
    state: t.state as TaskState,
    attempt: t.attempt,
    startedAt: iso(t.startedAt),
    finishedAt: iso(t.finishedAt),
    ms: msBetween(t.startedAt, t.finishedAt),
    linesAdded: t.linesAdded,
    linesDeleted: t.linesDeleted,
    files: filesOf(t.diffFiles),
    failureCause: t.failureCause,
    retryVerdict: t.retryVerdict,
    attempts: attemptsOf(t.id).map((a) => ({
      attempt: a.attempt,
      startedAt: iso(a.startedAt),
      finishedAt: iso(a.finishedAt),
      ms: msBetween(a.startedAt, a.finishedAt),
      outcome: a.outcome,
      failureCause: a.failureCause,
      retryVerdict: a.retryVerdict,
    })),
    tokens: totalsOf(callRows.filter((c) => c.taskId === t.id)),
  }));

  /* ---- arbitration ---- */
  const questionById = new Map(questionRows.map((q) => [q.id, q]));
  const deciderOf = (d: (typeof decisionRows)[number]): Decider =>
    d.questionId && questionById.get(d.questionId)?.status === 'expired'
      ? 'timeout'
      : d.decidedBy;
  const retries: RunMetrics['arbitration']['retries'] = [];
  for (const t of taskRows) {
    const rows = attemptsOf(t.id);
    for (let n = 2; n <= t.attempt; n++) {
      const row = rows.find((a) => a.attempt === n);
      const previous = rows.find((a) => a.attempt === n - 1);
      retries.push({
        taskSeq: t.seq,
        attempt: n,
        decidedBy: 'runner',
        reason: previous?.failureCause ?? null,
        at: iso(row?.startedAt ?? row?.createdAt ?? null),
      });
    }
  }
  /** Who dropped a task: a decision removing it, its escalation's decision, or an expired question. */
  const dropDecider = (t: (typeof taskRows)[number]) => {
    const removed = decisionRows.find((d) =>
      (d.planChanges as { op?: string; engineTaskId?: string }[]).some(
        (c) => c.op === 'remove' && c.engineTaskId === t.engineTaskId,
      ),
    );
    if (removed) return { decidedBy: deciderOf(removed), reason: removed.reasoning };
    const blocking = blockRows
      .filter((b) => b.taskId === t.id)
      .map((b) => questionById.get(b.questionId))
      .filter((q) => q !== undefined);
    const escalationIds = new Set([
      ...escalationRows.filter((e) => e.taskId === t.id).map((e) => e.id),
      ...blocking.map((q) => q.escalationId).filter((id) => id !== null),
    ]);
    const decision = [...decisionRows]
      .reverse()
      .find(
        (d) =>
          (d.escalationId && escalationIds.has(d.escalationId)) ||
          (d.questionId && blocking.some((q) => q.id === d.questionId)),
      );
    if (decision) return { decidedBy: deciderOf(decision), reason: decision.reasoning };
    if (blocking.some((q) => q.status === 'expired'))
      return { decidedBy: 'timeout' as const, reason: null };
    return { decidedBy: 'runner' as const, reason: null };
  };
  const stops: RunMetrics['arbitration']['stops'] = [
    ...taskRows
      .filter((t) => t.state === 'not_done' || t.state === 'dropped')
      .map((t) => ({
        kind: t.state === 'not_done' ? ('task_not_done' as const) : ('task_dropped' as const),
        taskSeq: t.seq,
        sliceSeq: sliceSeq(t.sliceId),
        ...(t.state === 'not_done'
          ? { decidedBy: 'runner' as const, reason: t.failureCause }
          : dropDecider(t)),
        at: iso(t.finishedAt),
      })),
    ...sliceRows
      .filter((s) => s.state === 'failed' || s.state === 'skipped')
      .map((s) => ({
        kind: s.state === 'failed' ? ('slice_failed' as const) : ('slice_skipped' as const),
        taskSeq: null,
        sliceSeq: s.seq,
        decidedBy: 'runner' as const,
        reason: s.failureReason,
        at: iso(sliceSpan(s.seq).ended),
      })),
  ];

  /* ---- gaps ---- */
  const gaps: string[] = [];
  if (run.purgedAt)
    gaps.push('The run’s data was purged 30 days after it ended: only the outcome is left.');
  else if (callRows.length === 0)
    gaps.push(
      'No token usage was recorded for this run: it ran before run metrics, on an older runner image, or no agent has finished a call yet.',
    );
  if (!run.purgedAt && taskRows.some((t) => t.state === 'merged') && mergeRows.length === 0)
    gaps.push('No merges were recorded for this run although tasks merged: it ran before run metrics, or on an older runner image.');
  gaps.push(...ENGINE_GAPS);

  const sliceRepoList = sliceRepoRows
    .map(({ sr, sliceId }) => ({ sr, seq: sliceSeqOf.get(sliceId) ?? 0 }))
    .sort((a, b) => a.seq - b.seq || (repoOf(a.sr.runRepoId) ?? '').localeCompare(repoOf(b.sr.runRepoId) ?? ''));

  return {
    schemaVersion: METRICS_SCHEMA_VERSION,
    runId: toApiId('run', run.id),
    title: run.title,
    status: run.status,
    purged: run.purgedAt !== null,
    provider: run.provider,
    accessMode: run.accessMode,
    autonomy: run.autonomy,
    models: { strong: run.strongModel, light: run.lightModel },
    createdAt: run.createdAt.toISOString(),
    endedAt: iso(run.endedAt),
    planning: {
      slicePrs: run.slicePrs,
      prSize: run.prSize,
      taskApproval: run.taskApproval,
      sliceCount: sliceRows.length,
      taskCount: taskRows.length,
    },
    time: {
      wallMs: Math.max(0, (run.endedAt ?? now).getTime() - run.createdAt.getTime()),
      computeMs: computeUsedMs(run, now),
      steps,
      msByStatus,
      sandboxes: sandboxRows.map((s) => ({
        job: s.job,
        sliceSeq: sliceSeq(s.sliceId),
        generation: s.generation,
        createdAt: s.createdAt.toISOString(),
        destroyedAt: iso(s.destroyedAt),
        ms: Math.max(0, (s.destroyedAt ?? now).getTime() - s.createdAt.getTime()),
        destroyReason: s.destroyReason,
      })),
    },
    tokens: {
      total: totalsOf(callRows),
      byRole: groupTotals(callRows, (c) => c.role),
      byModel: groupTotals(callRows, (c) => c.model ?? 'unknown'),
      calls: callRows.map(callView),
    },
    slices: slicesOut,
    tasks: tasksOut,
    merges: mergeRows.map((m) => ({
      kind: m.kind,
      repo: repoOf(m.runRepoId),
      sliceSeq: sliceSeq(m.sliceId),
      taskSeq: taskSeqOf(m.taskId),
      sourceRef: m.sourceRef,
      targetRef: m.targetRef,
      conflicted: m.conflicted,
      conflictedFiles: m.conflictedFiles,
      outcome: m.outcome,
      resolverAttempts: m.resolverAttempts,
      detail: m.detail,
      startedAt: iso(m.startedAt),
      finishedAt: iso(m.finishedAt),
    })),
    arbitration: {
      escalations: escalationRows.map((e) => ({
        id: toApiId('esc', e.id),
        taskSeq: taskSeqOf(e.taskId),
        category: e.category,
        reason: e.reason,
        status: e.status,
        createdAt: e.createdAt.toISOString(),
        resolvedAt: iso(e.resolvedAt),
      })),
      questions: questionRows.map((q) => ({
        id: toApiId('q', q.id),
        kind: q.kind,
        escalationId: q.escalationId ? toApiId('esc', q.escalationId) : null,
        prompt: q.prompt,
        reason: q.reason,
        status: q.status,
        answerOptionId: q.answerOptionId,
        answeredVia: q.answeredVia,
        createdAt: q.createdAt.toISOString(),
        answeredAt: iso(q.answeredAt),
        expiresAt: q.expiresAt.toISOString(),
        blocksTaskSeqs: blockRows
          .filter((b) => b.questionId === q.id)
          .map((b) => taskSeqOf(b.taskId))
          .filter((n): n is number => n !== null)
          .sort((a, b) => a - b),
      })),
      decisions: decisionRows.map((d) => ({
        id: toApiId('dec', d.id),
        decidedBy: deciderOf(d),
        action: d.action,
        summary: d.summary,
        reasoning: d.reasoning,
        escalationId: d.escalationId ? toApiId('esc', d.escalationId) : null,
        questionId: d.questionId ? toApiId('q', d.questionId) : null,
        planChanges: (d.planChanges as unknown[]) ?? [],
        createdAt: d.createdAt.toISOString(),
      })),
      retries,
      stops,
    },
    outcome: {
      status: run.status,
      endReason: run.endReason,
      endKind: run.endKind,
      endCause: run.endCause,
      endDetail: run.endDetail,
      refunded: run.hoursRefundedAt !== null,
      testPlan: run.testPlan ?? null,
      repos: repoRows.map((r) => ({
        repo: r.fullName,
        baseBranch: r.baseBranch,
        baseSha: r.baseSha,
      })),
      prs: sliceRepoList.map(({ sr, seq }) => ({
        repo: repoOf(sr.runRepoId) ?? '',
        sliceSeq: seq,
        branch: sr.headBranch,
        prUrl: sr.prUrl,
        prNumber: sr.prNumber,
        prState: sr.prState,
        headSha: sr.pushedSha,
        publishState: sr.publishState,
      })),
    },
    gaps,
  };
}
