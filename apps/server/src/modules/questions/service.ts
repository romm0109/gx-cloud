import type {
  QuestionOption,
  QuestionView,
  RunnerEvent,
} from '@graph-execution-cloud/contracts';
import {
  escalations,
  questionBlocks,
  questions,
  runRepos,
  runs,
  sandboxes,
  slices,
  tasks,
  withTx,
  type Db,
  type Tx,
} from '@graph-execution-cloud/db';
import { fromApiId, redact, toApiId } from '@graph-execution-cloud/shared';
import { and, asc, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { appendRunEvent } from '../events/service.js';
import {
  closeNotifications,
  notify,
  retireNotifications,
} from '../notifications/service.js';
import { getRepoSecrets } from '../repos/service.js';
import { sendCommand } from '../runs/commands.js';
import { moveRun } from '../runs/state.js';
import { countAgain } from '../runs/ai-wait.js';
import { scheduleSlices } from '../sandboxes/slice-jobs.js';
import type { PlanLimits } from '../usage/limits.js';

/**
 * Questions (PRD 6.6, 7.9): the runner opens them with `question_opened`, the user answers
 * them on the web or through MCP `answer_questions`, and each answer becomes a runner command.
 */

type RunRow = typeof runs.$inferSelect;
type QuestionRow = typeof questions.$inferSelect;
type QuestionOpened = Extract<RunnerEvent, { type: 'question_opened' }>;

const DEFAULT_ANSWER_WINDOW_MS = 3 * 3600_000;

/* ---------------- Errors ---------------- */

export const questionNotFound = (questionId?: string) =>
  new AppError(
    404,
    'question_not_found',
    "This question doesn't exist or belongs to another account.",
    questionId ? { questionId } : undefined,
  );

const questionNotOpen = (q: QuestionRow) =>
  new AppError(
    409,
    'question_not_open',
    q.status === 'withdrawn'
      ? 'This question was withdrawn because the run ended.'
      : q.status === 'expired'
        ? `The time to answer this question ran out at ${formatTime(q.expiresAt)}.`
        : 'This question was already answered.',
    { questionId: toApiId('q', q.id) },
  );

const questionExpired = (q: QuestionRow) =>
  new AppError(
    409,
    'question_expired',
    `The time to answer this question ran out at ${formatTime(q.expiresAt)}.`,
    { questionId: toApiId('q', q.id) },
  );

const invalidOption = (q: QuestionRow, optionId: string) =>
  new AppError(
    400,
    'invalid_option',
    `Option "${optionId}" isn't one of this question's options.`,
    {
      questionId: toApiId('q', q.id),
    },
  );

export const APPROVAL_NEEDS_TEXT = 'Write what to change, or approve the tasks';

const approvalWithoutFeedback = (questionId: string) =>
  new AppError(400, 'invalid_request', APPROVAL_NEEDS_TEXT, { questionId });

const emptyAnswer = (questionId: string) =>
  new AppError(400, 'empty_answer', 'Choose an option or write an answer.', {
    questionId,
  });

/** `19 Nov 2026, 15:00 UTC` */
function formatTime(d: Date): string {
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** The question's uuid from an API id (`q_…`) or a plain uuid; null when it's neither. */
export function parseQuestionId(id: string): string | null {
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  )
    return id.toLowerCase();
  try {
    return fromApiId('q', id);
  } catch {
    return null;
  }
}

/* ---------------- Opening ---------------- */

async function runSecrets(
  tx: Tx,
  deps: Pick<Deps, 'crypto'>,
  runId: string,
): Promise<string[]> {
  const rows = await tx
    .select({ repoId: runRepos.repoId })
    .from(runRepos)
    .where(and(eq(runRepos.runId, runId), isNotNull(runRepos.repoId)));
  const values: string[] = [];
  for (const r of rows)
    values.push(
      ...Object.values(await getRepoSecrets(tx, r.repoId!, deps.crypto)),
    );
  return values;
}

/**
 * Saves a question the runner opened, the tasks it blocks, notifies the user (`input_needed`)
 * and appends `question.opened`. A question that breaks a rule, or that exists already, is
 * logged and skipped, except one a cancel withdrew: a resumed run's sandbox asks it again with
 * the same id, and it opens again. Returns whether it was saved.
 */
export async function openQuestion(
  tx: Tx,
  deps: Pick<Deps, 'jobs' | 'clock' | 'logger' | 'crypto' | 'config'>,
  run: RunRow,
  event: QuestionOpened,
): Promise<boolean> {
  const skip = (why: string) => {
    deps.logger.warn(
      { runId: run.id, questionId: event.questionId, kind: event.kind },
      `question_opened skipped: ${why}`,
    );
    return false;
  };

  if (event.options.length < 2 || event.options.length > 4)
    return skip('it needs 2 to 4 options');
  if (event.options.filter((o) => o.recommended).length !== 1)
    return skip('exactly one option must be recommended');
  if (new Set(event.options.map((o) => o.id)).size !== event.options.length)
    return skip('option ids repeat');

  const [existing] = await tx
    .select()
    .from(questions)
    .where(eq(questions.id, event.questionId))
    .limit(1);
  if (existing) {
    if (existing.runId !== run.id)
      return skip('the question id belongs to another run');
    if (existing.reaskedFromId && existing.status === 'open')
      return openReasked(tx, deps, run, existing);
    // The cancel withdrew it and the run was resumed: its new sandbox waits on it again.
    if (existing.status === 'withdrawn' && !run.cancelRequestedAt)
      return reopenWithdrawn(tx, deps, run, existing);
    return false; // a repeated event
  }

  let escalationId: string | null = null;
  if (event.kind === 'escalation') {
    if (!event.escalationId)
      return skip('an escalation question needs its escalation');
    const [esc] = await tx
      .select({ id: escalations.id })
      .from(escalations)
      .where(
        and(
          eq(escalations.id, event.escalationId),
          eq(escalations.runId, run.id),
        ),
      )
      .limit(1);
    if (!esc) return skip("the escalation isn't the run's");
    escalationId = esc.id;
  } else if (event.escalationId) {
    const [esc] = await tx
      .select({ id: escalations.id })
      .from(escalations)
      .where(
        and(
          eq(escalations.id, event.escalationId),
          eq(escalations.runId, run.id),
        ),
      )
      .limit(1);
    escalationId = esc?.id ?? null;
  }

  let parentQuestionId: string | null = null;
  if (event.kind === 'follow_up') {
    if (!event.parentQuestionId)
      return skip('a follow-up needs its parent question');
    const [parent] = await tx
      .select({
        id: questions.id,
        kind: questions.kind,
        escalationId: questions.escalationId,
      })
      .from(questions)
      .where(
        and(
          eq(questions.id, event.parentQuestionId),
          eq(questions.runId, run.id),
        ),
      )
      .for('update');
    if (!parent) return skip("the parent question isn't the run's");
    if (parent.kind === 'follow_up')
      return skip('a follow-up gets no follow-up of its own');
    const [other] = await tx
      .select({ id: questions.id })
      .from(questions)
      .where(
        and(
          eq(questions.parentQuestionId, parent.id),
          eq(questions.kind, 'follow_up'),
        ),
      )
      .limit(1);
    if (other) return skip('the parent question has a follow-up already');
    parentQuestionId = parent.id;
    escalationId ??= parent.escalationId;
  }

  const secrets = await runSecrets(tx, deps, run.id);
  const r = (s: string) => redact(s, secrets);
  const options: QuestionOption[] = event.options.map((o) => ({
    id: o.id,
    label: r(o.label),
    detail: r(o.detail),
    recommended: o.recommended,
  }));
  const evidence = event.evidence
    ? event.evidence.map((e) =>
        e.type === 'spec'
          ? { ...e, quote: r(e.quote) }
          : e.type === 'note'
            ? { ...e, text: r(e.text) }
            : {
                ...e,
                path: r(e.path),
                snippet: e.snippet.map((l) => ({ ...l, code: r(l.code) })),
              },
      )
    : null;

  const now = deps.clock.now();
  const windowMs =
    (run.limits as Partial<PlanLimits>).answerWindowMs ??
    DEFAULT_ANSWER_WINDOW_MS;
  const prompt = r(event.prompt);
  const [row] = await tx
    .insert(questions)
    .values({
      id: event.questionId,
      runId: run.id,
      kind: event.kind,
      escalationId,
      parentQuestionId,
      prompt,
      reason: r(event.reason),
      evidence,
      options,
      recommendationReason: r(event.recommendationReason),
      status: 'open',
      expiresAt: new Date(now.getTime() + windowMs),
      createdAt: now,
    })
    .onConflictDoNothing({ target: questions.id })
    .returning({ id: questions.id });
  if (!row) return false;

  if (event.blocksEngineTaskIds.length > 0) {
    const blocked = await tx
      .select({ id: tasks.id, engineTaskId: tasks.engineTaskId })
      .from(tasks)
      .where(
        and(
          eq(tasks.runId, run.id),
          inArray(tasks.engineTaskId, event.blocksEngineTaskIds),
        ),
      );
    const unknown = event.blocksEngineTaskIds.filter(
      (e) => !blocked.some((b) => b.engineTaskId === e),
    );
    if (unknown.length > 0)
      deps.logger.warn(
        { runId: run.id, unknown },
        'question blocks unknown tasks, ignored',
      );
    if (blocked.length > 0) {
      await tx
        .insert(questionBlocks)
        .values(blocked.map((b) => ({ questionId: row.id, taskId: b.id })))
        .onConflictDoNothing();
    }
  }

  const runApiId = toApiId('run', run.id);
  const qApiId = toApiId('q', row.id);
  await notify(tx, deps, {
    userId: run.userId,
    kind: 'input_needed',
    runId: run.id,
    questionId: row.id,
    dedupeKey: `input_needed:${row.id}`,
    text: `${run.title}: ${prompt}`,
    href: `/runs/${runApiId}/questions/${qApiId}`,
  });
  await appendRunEvent(tx, {
    runId: run.id,
    type: 'question.opened',
    data: {
      questionId: qApiId,
      kind: event.kind,
      parentQuestionId: parentQuestionId
        ? toApiId('q', parentQuestionId)
        : null,
    },
  });
  return true;
}

/**
 * A continuation's runner opens a question the server saved when the run was continued
 * (`reasked_from_id`): its answer window starts now, the user is notified (`input_needed`)
 * and `question.opened` is appended. Only the first time: a repeated event changes nothing.
 */
async function openReasked(
  tx: Tx,
  deps: Pick<Deps, 'jobs' | 'clock' | 'logger' | 'crypto' | 'config'>,
  run: RunRow,
  q: QuestionRow,
): Promise<boolean> {
  const qApiId = toApiId('q', q.id);
  const now = deps.clock.now();
  const windowMs =
    (run.limits as Partial<PlanLimits>).answerWindowMs ??
    DEFAULT_ANSWER_WINDOW_MS;
  const runApiId = toApiId('run', run.id);
  // Only the first time: the `input_needed` notification is deduped per question, so it is the
  // fact that the question was opened (not a search of the event log).
  const sent = await notify(tx, deps, {
    userId: run.userId,
    kind: 'input_needed',
    runId: run.id,
    questionId: q.id,
    dedupeKey: `input_needed:${q.id}`,
    text: `${run.title}: ${q.prompt}`,
    href: `/runs/${runApiId}/questions/${qApiId}`,
  });
  if (!sent) return false;
  await tx
    .update(questions)
    .set({ expiresAt: new Date(now.getTime() + windowMs) })
    .where(eq(questions.id, q.id));
  await appendRunEvent(tx, {
    runId: run.id,
    type: 'question.opened',
    data: {
      questionId: qApiId,
      kind: q.kind,
      parentQuestionId: null,
      reaskedFrom: toApiId('q', q.reaskedFromId!),
    },
  });
  return true;
}

/**
 * A resumed run's sandbox asks a question again that the cancel withdrew: it is open again with a
 * full answer window (`created_at` too, the reminders count from it), and the user is notified
 * and reminded like the first time.
 */
async function reopenWithdrawn(
  tx: Tx,
  deps: Pick<Deps, 'jobs' | 'clock' | 'logger' | 'crypto' | 'config'>,
  run: RunRow,
  q: QuestionRow,
): Promise<boolean> {
  const qApiId = toApiId('q', q.id);
  const now = deps.clock.now();
  const windowMs =
    (run.limits as Partial<PlanLimits>).answerWindowMs ??
    DEFAULT_ANSWER_WINDOW_MS;
  await tx
    .update(questions)
    .set({
      status: 'open',
      createdAt: now,
      expiresAt: new Date(now.getTime() + windowMs),
    })
    .where(eq(questions.id, q.id));
  await retireNotifications(tx, q.id, now);
  await notify(tx, deps, {
    userId: run.userId,
    kind: 'input_needed',
    runId: run.id,
    questionId: q.id,
    dedupeKey: `input_needed:${q.id}`,
    text: `${run.title}: ${q.prompt}`,
    href: `/runs/${toApiId('run', run.id)}/questions/${qApiId}`,
  });
  await appendRunEvent(tx, {
    runId: run.id,
    type: 'question.opened',
    data: {
      questionId: qApiId,
      kind: q.kind,
      parentQuestionId: q.parentQuestionId
        ? toApiId('q', q.parentQuestionId)
        : null,
    },
  });
  return true;
}

/* ---------------- Views ---------------- */

type ViewDeps = Pick<Deps, 'config'>;

const questionUrl = (deps: ViewDeps, runApiId: string, qApiId: string) =>
  `${deps.config.APP_URL.replace(/\/$/, '')}/runs/${runApiId}/questions/${qApiId}`;

/** Views of the given rows, in the same order. */
export async function toQuestionViews(
  deps: ViewDeps,
  db: Db | Tx,
  rows: QuestionRow[],
): Promise<QuestionView[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((q) => q.id);
  const runIds = [...new Set(rows.map((q) => q.runId))];
  const escIds = [
    ...new Set(
      rows.map((q) => q.escalationId).filter((x): x is string => Boolean(x)),
    ),
  ];
  const [runRows, blockRows, escRows, followUps] = await Promise.all([
    db
      .select({ id: runs.id, title: runs.title })
      .from(runs)
      .where(inArray(runs.id, runIds)),
    db
      .select({ questionId: questionBlocks.questionId, seq: tasks.seq })
      .from(questionBlocks)
      .innerJoin(tasks, eq(tasks.id, questionBlocks.taskId))
      .where(inArray(questionBlocks.questionId, ids)),
    escIds.length === 0
      ? Promise.resolve([] as { id: string; seq: number | null }[])
      : db
          .select({ id: escalations.id, seq: tasks.seq })
          .from(escalations)
          // A review step's escalation has no task (`taskSeq` null).
          .leftJoin(tasks, eq(tasks.id, escalations.taskId))
          .where(inArray(escalations.id, escIds)),
    db
      .select({ id: questions.id, parentId: questions.parentQuestionId })
      .from(questions)
      .where(
        and(
          inArray(questions.parentQuestionId, ids),
          eq(questions.kind, 'follow_up'),
        ),
      ),
  ]);
  return rows.map((q) => {
    const runApiId = toApiId('run', q.runId);
    const id = toApiId('q', q.id);
    const followUp = followUps.find((f) => f.parentId === q.id);
    return {
      id,
      runId: runApiId,
      runTitle: runRows.find((r) => r.id === q.runId)?.title ?? '',
      kind: q.kind,
      status: q.status,
      prompt: q.prompt,
      reason: q.reason,
      evidence: (q.evidence as QuestionView['evidence']) ?? null,
      options: q.options as QuestionOption[],
      recommendationReason: q.recommendationReason,
      taskSeq: escRows.find((e) => e.id === q.escalationId)?.seq ?? null,
      blocksTaskSeqs: blockRows
        .filter((b) => b.questionId === q.id)
        .map((b) => b.seq)
        .sort((a, b) => a - b),
      expiresAt: q.expiresAt.toISOString(),
      createdAt: q.createdAt.toISOString(),
      answer:
        q.status === 'answered' && q.answeredVia && q.answeredAt
          ? {
              optionId: q.answerOptionId,
              text: q.answerText,
              via: q.answeredVia,
              at: q.answeredAt.toISOString(),
            }
          : null,
      parentQuestionId: q.parentQuestionId
        ? toApiId('q', q.parentQuestionId)
        : null,
      followUpId: followUp ? toApiId('q', followUp.id) : null,
      url: questionUrl(deps, runApiId, id),
    };
  });
}

/** The user's question by API id, with its run. Throws `question_not_found`. */
async function getOwnedQuestion(db: Db | Tx, userId: string, apiId: string) {
  const id = parseQuestionId(apiId);
  if (!id) throw questionNotFound();
  const [row] = await db
    .select({ question: questions, run: runs })
    .from(questions)
    .innerJoin(runs, eq(runs.id, questions.runId))
    .where(and(eq(questions.id, id), eq(runs.userId, userId)))
    .limit(1);
  if (!row) throw questionNotFound();
  return row;
}

/** The run's open questions, oldest first (the order the question page counts them in). */
async function openQuestionRows(
  db: Db | Tx,
  runId: string,
): Promise<QuestionRow[]> {
  return db
    .select()
    .from(questions)
    .where(and(eq(questions.runId, runId), eq(questions.status, 'open')))
    .orderBy(asc(questions.createdAt), asc(questions.id));
}

export async function getQuestionView(
  deps: Pick<Deps, 'db' | 'config'>,
  userId: string,
  questionId: string,
): Promise<{
  question: QuestionView;
  run: { id: string; title: string; status: string };
  openQuestionIds: string[];
}> {
  const { question, run } = await getOwnedQuestion(deps.db, userId, questionId);
  const [[view], open] = await Promise.all([
    toQuestionViews(deps, deps.db, [question]),
    openQuestionRows(deps.db, run.id),
  ]);
  return {
    question: view!,
    run: { id: toApiId('run', run.id), title: run.title, status: run.status },
    openQuestionIds: open.map((q) => toApiId('q', q.id)),
  };
}

/** The run's questions: open ones first (oldest first), then the rest, newest first. */
export async function listRunQuestions(
  deps: Pick<Deps, 'db' | 'config'>,
  userId: string,
  runApiId: string,
  opts: { status?: 'open' | 'all' } = {},
): Promise<QuestionView[]> {
  let runId: string;
  try {
    runId = fromApiId('run', runApiId);
  } catch {
    throw runNotFoundError(runApiId);
  }
  const [run] = await deps.db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.userId, userId)))
    .limit(1);
  if (!run) throw runNotFoundError(runApiId);
  const conds = [eq(questions.runId, runId)];
  if (opts.status === 'open') conds.push(eq(questions.status, 'open'));
  const rows = await deps.db
    .select()
    .from(questions)
    .where(and(...conds))
    .orderBy(asc(questions.createdAt), asc(questions.id));
  const open = rows.filter((q) => q.status === 'open');
  const rest = rows.filter((q) => q.status !== 'open').reverse();
  return toQuestionViews(deps, deps.db, [...open, ...rest]);
}

const runNotFoundError = (id: string) =>
  new AppError(
    404,
    'run_not_found',
    `Run ${id} doesn't exist or belongs to another account.`,
  );

/** The open questions of a run by uuid, as views (for `get_run_status`). */
export async function openQuestionViews(
  deps: Pick<Deps, 'db' | 'config'>,
  runId: string,
): Promise<QuestionView[]> {
  return toQuestionViews(deps, deps.db, await openQuestionRows(deps.db, runId));
}

/** Whether the run has an open question (an approval question counts). */
export async function hasOpenQuestion(tx: Tx, runId: string): Promise<boolean> {
  const [q] = await tx
    .select({ id: questions.id })
    .from(questions)
    .where(and(eq(questions.runId, runId), eq(questions.status, 'open')))
    .limit(1);
  return Boolean(q);
}

/* ---------------- Answering ---------------- */

export interface AnswerItem {
  /** uuid or `q_…` */
  questionId: string;
  optionId?: string;
  text?: string;
}

/**
 * Saves the answers in one transaction (all or nothing), then sends each run one `answers`
 * command, plus one `approval` command per approval question, and resumes a paused sandbox.
 */
export async function answerQuestions(
  deps: Pick<Deps, 'db' | 'config' | 'clock' | 'jobs' | 'logger'>,
  userId: string,
  answers: AnswerItem[],
  via: 'web' | 'agent',
  opts: { runId?: string } = {},
): Promise<QuestionView[]> {
  return withTx(deps.db, async (tx) => {
    const now = deps.clock.now();
    const saved: QuestionRow[] = [];
    const seen = new Set<string>();

    for (const a of answers) {
      const optionId = a.optionId || undefined;
      const text = a.text?.trim() || undefined;
      const id = parseQuestionId(a.questionId);
      if (!id) throw questionNotFound(a.questionId);
      // Lock order: run → sandbox → questions. The run first, then the question.
      const [peek] = await tx
        .select({ runId: questions.runId })
        .from(questions)
        .where(eq(questions.id, id))
        .limit(1);
      if (!peek) throw questionNotFound(a.questionId);
      const [owner] = await tx
        .select({ userId: runs.userId })
        .from(runs)
        .where(eq(runs.id, peek.runId))
        .for('update');
      if (owner?.userId !== userId) throw questionNotFound(a.questionId);
      const [q] = await tx
        .select()
        .from(questions)
        .where(eq(questions.id, id))
        .for('update');
      if (!q) throw questionNotFound(a.questionId);
      if (opts.runId && q.runId !== opts.runId)
        throw questionNotFound(a.questionId);
      // An approval is `approve`, or feedback: free text, with or without the `feedback` option.
      if (q.kind === 'approval' && optionId !== 'approve' && !text)
        throw approvalWithoutFeedback(a.questionId);
      if (!optionId && !text) throw emptyAnswer(a.questionId);
      if (seen.has(q.id) || q.status !== 'open')
        throw questionNotOpen(
          seen.has(q.id) ? { ...q, status: 'answered' } : q,
        );
      if (q.expiresAt.getTime() <= now.getTime()) throw questionExpired(q);
      if (
        optionId &&
        !(q.options as QuestionOption[]).some((o) => o.id === optionId)
      )
        throw invalidOption(q, optionId);
      seen.add(q.id);

      const [updated] = await tx
        .update(questions)
        .set({
          answerOptionId: optionId ?? null,
          answerText: text ?? null,
          answeredVia: via,
          answeredAt: now,
          status: 'answered',
        })
        .where(eq(questions.id, q.id))
        .returning();
      saved.push(updated!);
      await appendRunEvent(tx, {
        runId: q.runId,
        type: 'question.answered',
        data: {
          questionId: toApiId('q', q.id),
          optionId: optionId ?? null,
          via,
        },
      });
    }

    // Answered: its "Needs you" items close, and the badge drops (R16).
    await closeNotifications(tx, {
      userId,
      kinds: ['input_needed', 'reminder'],
      questionIds: saved.map((q) => q.id),
      now,
    });

    for (const runId of [...new Set(saved.map((q) => q.runId))]) {
      const ofRun = saved.filter((q) => q.runId === runId);
      for (const q of ofRun.filter((x) => x.kind === 'approval')) {
        const approved = q.answerOptionId === 'approve';
        await sendCommand(tx, runId, 'approval', {
          questionId: q.id,
          approved,
          feedback: q.answerText,
          expired: false,
        });
        // Approved: the work starts. Feedback: the planner makes a new list.
        const target = approved ? 'running' : 'planning';
        const [cur] = await tx
          .select({ status: runs.status })
          .from(runs)
          .where(eq(runs.id, runId));
        // Already there (e.g. a recovery resumed the run as `planning`): nothing to move.
        if (cur?.status !== target)
          await moveRun(tx, runId, target, {}, { logger: deps.logger, now });
        // Approved: the root slices get their sandboxes (R4).
        if (approved) await scheduleSlices(tx, deps, runId);
      }
      const others = ofRun.filter((x) => x.kind !== 'approval');
      // Each answer goes back to the sandbox that asked (a run has several, R4).
      const askers = [...new Set(others.map((q) => q.sandboxId ?? null))];
      for (const asker of askers) {
        await sendCommand(
          tx,
          runId,
          'answers',
          {
            answers: others
              .filter((q) => (q.sandboxId ?? null) === asker)
              .map((q) => ({
                questionId: q.id,
                optionId: q.answerOptionId,
                text: q.answerText,
                expired: false,
              })),
          },
          asker ?? undefined,
        );
      }
      await resumeAfterAnswer(tx, deps, runId, now);
    }

    return toQuestionViews(deps, tx, saved);
  });
}

/**
 * A newer sandbox of the run asked a question an older one opened (the same question id): a main
 * sandbox started again from its pause checkpoint after a cold pause (R4), or after a recovery,
 * asks the questions it was waiting on again. The answer goes to the sandbox that asks now: an
 * open question's answer will, and one already answered (or expired) is sent to it at once.
 * Returns whether anything was done.
 */
export async function reaskedByNewSandbox(
  tx: Tx,
  runId: string,
  questionId: string,
  sandboxId: string,
): Promise<boolean> {
  const [q] = await tx
    .select()
    .from(questions)
    .where(and(eq(questions.id, questionId), eq(questions.runId, runId)))
    .for('update');
  if (!q || q.sandboxId === sandboxId) return false;
  await tx
    .update(questions)
    .set({ sandboxId })
    .where(eq(questions.id, q.id));
  if (q.status === 'open' || q.status === 'withdrawn') return true;
  if (q.kind === 'approval') {
    if (q.status !== 'answered') return true;
    await sendCommand(tx, runId, 'approval', {
      questionId: q.id,
      approved: q.answerOptionId === 'approve',
      feedback: q.answerText,
      expired: false,
    }, sandboxId);
    return true;
  }
  const options = q.options as QuestionOption[];
  const answer =
    q.status === 'answered'
      ? { questionId: q.id, optionId: q.answerOptionId, text: q.answerText, expired: false }
      : {
          // Expired: the recommended option, as the expiry sent it.
          questionId: q.id,
          optionId: (options.find((o) => o.recommended) ?? options[0])?.id ?? null,
          text: null,
          expired: false,
          byExpiry: true,
        };
  await sendCommand(tx, runId, 'answers', { answers: [answer] }, sandboxId);
  return true;
}

/**
 * The plan is final (approved, or saved in a run without task approval), but the run was
 * cancelled or lost its sandbox before the runner went on, and came back in `planning`: it goes
 * on to `running`, as it did the first time. Returns whether it moved.
 */
export async function goOnWithFinalPlan(
  tx: Tx,
  deps: Parameters<typeof scheduleSlices>[1],
  run: RunRow,
): Promise<boolean> {
  if (run.status !== 'planning' || run.cancelRequestedAt) return false;
  const [planned] = await tx
    .select({ id: slices.id })
    .from(slices)
    .where(eq(slices.runId, run.id))
    .limit(1);
  if (!planned) return false;
  if (run.taskApproval) {
    const [approved] = await tx
      .select({ id: questions.id })
      .from(questions)
      .where(
        and(
          eq(questions.runId, run.id),
          eq(questions.kind, 'approval'),
          eq(questions.status, 'answered'),
          eq(questions.answerOptionId, 'approve'),
        ),
      )
      .limit(1);
    if (!approved) return false;
  }
  await moveRun(tx, run.id, 'running', {}, {
    logger: deps.logger,
    now: deps.clock.now(),
  });
  await scheduleSlices(tx, deps, run.id);
  return true;
}

/**
 * The runner goes on after an answer (or an expiry): a paused sandbox is resumed, else compute
 * counts again while the run is active.
 */
export async function resumeAfterAnswer(
  tx: Tx,
  deps: Pick<Deps, 'jobs' | 'logger'>,
  runId: string,
  now: Date,
): Promise<void> {
  const [sandbox] = await tx
    .select({ status: sandboxes.status, destroyReason: sandboxes.destroyReason })
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'main')))
    .orderBy(desc(sandboxes.generation))
    .limit(1);
  const coldPaused =
    sandbox?.status === 'destroyed' && sandbox.destroyReason === 'cold_pause';
  if (sandbox?.status === 'paused' || coldPaused) {
    // `resume_sandbox` resumes it (a cold-paused one starts again from its pause checkpoint,
    // R4), then compute counts. The runner gets the commands when it wakes.
    await deps.jobs.add(
      tx,
      'resume_sandbox',
      { runId },
      { jobKey: `resume_sandbox:${runId}` },
    );
  } else {
    // Not paused yet (or never): the runner goes on now, so compute counts again.
    const [run] = await tx
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId))
      .for('update');
    if (run?.status === 'running') await countAgain(tx, runId, run.status, now);
    else await leaveWaitingForYou(tx, deps, runId, now);
  }
}

/**
 * A run that waited for the user because nothing could go on (R8) goes back to the step that
 * asked once no question is open: `planning` for the planner's questions, else `running`
 * (`runs.resume_status`, set by `idle`). The step's clock starts again: the wait isn't slow work.
 * (An approval's answer moves the run itself.)
 */
export async function leaveWaitingForYou(
  tx: Tx,
  deps: Pick<Deps, 'logger'>,
  runId: string,
  now: Date,
): Promise<void> {
  const [run] = await tx
    .select({ status: runs.status, resumeStatus: runs.resumeStatus })
    .from(runs)
    .where(eq(runs.id, runId))
    .for('update');
  if (run?.status !== 'waiting_for_you' || (await hasOpenQuestion(tx, runId)))
    return;
  const to = run.resumeStatus === 'planning' ? 'planning' : 'running';
  await moveRun(tx, runId, to, {}, { logger: deps.logger, now });
}
