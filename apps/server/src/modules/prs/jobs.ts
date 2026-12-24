import {
  decisions,
  escalations,
  questionBlocks,
  questions,
  runRepos,
  runs,
  tasks,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { cancelEndReason, type CancelReason } from '../runs/cancel-reason.js';
import { AppError } from '../../lib/errors.js';
import { isGitHubAuthError } from '../github/revocation.js';
import type { PrDecision, PrTask } from './description.js';
import { git, isGitAuthFailure, isGitWorkflowScopeRejection } from './git.js';

/**
 * Shared helpers of PR publishing (run redesign R8): the run's data for the descriptions, the
 * commit identity and the branch checks. Every run publishes per slice (`publish_slice`,
 * `slice-publish.ts`), with the slice's demo already in its PR's first description.
 */

export type RunRow = typeof runs.$inferSelect;
export type RunRepoRow = typeof runRepos.$inferSelect;
export type TaskRow = typeof tasks.$inferSelect;

export const COMMITTER = { name: 'gx Cloud', email: 'bot@gx-cloud.invalid' };

export interface RunData {
  run: RunRow;
  apiId: string;
  repos: RunRepoRow[];
  tasks: TaskRow[];
  decisions: PrDecision[];
  unanswered: { prompt: string; droppedSeqs: number[] }[];
  /** Why the run's cancel was requested (`cancelEndReason`), when it was. */
  cancelReason: CancelReason | null;
}

export async function loadRunData(deps: Deps, run: RunRow): Promise<RunData> {
  const db = deps.db;
  const [repoRows, taskRows, decisionRows, expired] =
    await Promise.all([
      db
        .select()
        .from(runRepos)
        .where(eq(runRepos.runId, run.id))
        .orderBy(asc(runRepos.position)),
      db
        .select()
        .from(tasks)
        .where(eq(tasks.runId, run.id))
        .orderBy(asc(tasks.seq)),
      Promise.resolve([run.id]).then((ids) =>
        db
          .select({
            decision: decisions,
            taskId: escalations.taskId,
            taskSeq: tasks.seq,
            reason: escalations.reason,
            prompt: questions.prompt,
          })
          .from(decisions)
          .leftJoin(escalations, eq(escalations.id, decisions.escalationId))
          .leftJoin(tasks, eq(tasks.id, escalations.taskId))
          .leftJoin(questions, eq(questions.id, decisions.questionId))
          .where(inArray(decisions.runId, ids))
          .orderBy(asc(decisions.createdAt), asc(decisions.id)),
      ),
      db
        .select()
        .from(questions)
        .where(
          and(eq(questions.runId, run.id), eq(questions.status, 'expired')),
        )
        .orderBy(asc(questions.createdAt), asc(questions.id)),
    ]);
  const seqOf = new Map(taskRows.map((t) => [t.id, t.seq]));
  const blocks =
    expired.length === 0
      ? []
      : await db
          .select()
          .from(questionBlocks)
          .where(
            inArray(
              questionBlocks.questionId,
              expired.map((q) => q.id),
            ),
          );
  const stateOf = new Map(taskRows.map((t) => [t.id, t.state]));
  const cancelReason = run.cancelRequestedAt
    ? await cancelEndReason(db as unknown as Parameters<typeof cancelEndReason>[0], run.id)
    : null;

  return {
    run,
    cancelReason,
    apiId: toApiId('run', run.id),
    repos: repoRows,
    tasks: taskRows,
    decisions: decisionRows.map(
      ({ decision, taskId, taskSeq, reason, prompt }) => ({
        decidedBy: decision.decidedBy,
        action: decision.action,
        summary: decision.summary,
        about: reason ?? prompt ?? null,
        taskSeq: taskId ? (seqOf.get(taskId) ?? taskSeq ?? null) : null,
        escalation: decision.escalationId !== null,
      }),
    ),
    unanswered: expired.map((q) => ({
      prompt: q.prompt,
      droppedSeqs: blocks
        .filter(
          (b) => b.questionId === q.id && stateOf.get(b.taskId) === 'dropped',
        )
        .map((b) => seqOf.get(b.taskId)!)
        .sort((a, b) => a - b),
    })),
  };
}

export const toPrTask = (t: TaskRow): PrTask => ({
  seq: t.seq,
  title: t.title,
  state: t.state,
  summary: t.summary,
});

export const SETUP_FILE = '.gx/setup.json';

/** Whether gx Cloud made `rev` (its squashed commits have gx Cloud as the committer). */
export async function madeByGx(cwd: string, rev: string): Promise<boolean> {
  const email = (
    await git(['show', '-s', '--format=%ce', rev], { cwd })
  ).trim();
  return email === COMMITTER.email;
}

/** Same tree and message: a continuation retried after its push. */
export async function sameContent(
  cwd: string,
  a: string,
  b: string,
): Promise<boolean> {
  const show = (rev: string) =>
    git(['show', '-s', '--format=%T%n%B', rev], { cwd });
  const [x, y] = await Promise.all([show(a), show(b)]);
  return x === y;
}

export function plural(n: number, one: string, many: string) {
  return n === 1 ? one : many;
}

/**
 * A GitHub 401, a git auth failure, a push GitHub refused for a missing `workflow` scope, or a
 * revoked connection (run-retry PRD §7.10). Each one waits for the user to reconnect GitHub.
 */
export const isRevoked = (err: unknown) =>
  isGitHubAuthError(err) ||
  isGitAuthFailure(err) ||
  isGitWorkflowScopeRejection(err) ||
  (err instanceof AppError && err.code === 'github_revoked');
