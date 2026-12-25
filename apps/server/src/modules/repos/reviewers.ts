import {
  BUILTIN_NAMES,
  BUILTIN_REPO_FILES,
  MAX_CUSTOM_REVIEWERS,
  defaultRepoFile,
  repoFileError,
  reviewerFilesError,
  reviewerIdFromName,
  reviewerInstructionsError,
  reviewerNameError,
  type CreateReviewerBody,
  type ReviewerDto,
  type ReviewerRepoFileResponse,
  type UpdateReviewerBody,
} from '@graph-execution-cloud/contracts';
import { repos, repoReviewers, withTx } from '@graph-execution-cloud/db';
import { and, asc, eq } from 'drizzle-orm';
import { BUILTIN_INSTRUCTIONS } from 'graph-execution/api';
import { gitWebUrl } from '../../config.js';
import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { withGitHub } from '../github/revocation.js';
import {
  buildReviewersFile,
  checkReviewersFile,
  type RepoReviewerRow,
} from './reviewers-file.js';

type RepoRow = typeof repos.$inferSelect;
type BuiltinId = 'code' | 'tester';

const MAX_REPO_FILE_BYTES = 100 * 1024;

const isBuiltin = (id: string): id is BuiltinId =>
  id === 'code' || id === 'tester';

const invalid = (message: string) =>
  new AppError(422, 'reviewer_invalid', message);

const notFound = () =>
  new AppError(404, 'reviewer_not_found', "That reviewer doesn't exist.");

const byCreated = (a: RepoReviewerRow, b: RepoReviewerRow) =>
  a.createdAt.getTime() - b.createdAt.getTime();

function toDto(row: RepoReviewerRow): ReviewerDto {
  return {
    id: row.reviewerId,
    builtin: false,
    name: row.name,
    instructions: row.instructions,
    defaultInstructions: null,
    customized: true,
    enabled: row.enabled,
    block: row.block,
    files: row.files,
    repoFile: row.repoFile,
    createdAt: row.createdAt.toISOString(),
  };
}

function builtinDto(id: BuiltinId, row?: RepoReviewerRow): ReviewerDto {
  return {
    id,
    builtin: true,
    name: BUILTIN_NAMES[id],
    instructions: row?.instructions ?? '',
    defaultInstructions: BUILTIN_INSTRUCTIONS[id],
    customized: !!row,
    enabled: true,
    block: 'block',
    files: [],
    repoFile: BUILTIN_REPO_FILES[id],
    createdAt: row ? row.createdAt.toISOString() : null,
  };
}

function dtosOf(rows: RepoReviewerRow[]): ReviewerDto[] {
  return [
    builtinDto(
      'code',
      rows.find((r) => r.reviewerId === 'code'),
    ),
    builtinDto(
      'tester',
      rows.find((r) => r.reviewerId === 'tester'),
    ),
    ...rows
      .filter((r) => !isBuiltin(r.reviewerId))
      .sort(byCreated)
      .map(toDto),
  ];
}

type Db = Deps['db'];
type Tx = Parameters<Parameters<typeof withTx>[1]>[0];

async function loadRows(db: Db | Tx, repoId: string) {
  return db
    .select()
    .from(repoReviewers)
    .where(eq(repoReviewers.repoId, repoId))
    .orderBy(asc(repoReviewers.createdAt));
}

export async function listReviewers(
  deps: Deps,
  repo: RepoRow,
): Promise<ReviewerDto[]> {
  return dtosOf(await loadRows(deps.db, repo.id));
}

/** Checks the whole file with the engine, with `next` replacing the rows it names. */
function checkWhole(rows: RepoReviewerRow[]): void {
  const file = buildReviewersFile(rows);
  const err = file ? checkReviewersFile(file) : null;
  if (err) throw invalid(err);
}

/** Every repo file of the reviewers other than `selfId` (built-ins included). */
function otherFiles(rows: RepoReviewerRow[], selfId: string): string[] {
  const files = [
    BUILTIN_REPO_FILES.code,
    BUILTIN_REPO_FILES.tester,
  ] as string[];
  for (const r of rows)
    if (r.reviewerId !== selfId && !isBuiltin(r.reviewerId))
      files.push(r.repoFile);
  return files.filter((f) => f !== undefined);
}

function validateCustom(
  f: { name: string; instructions: string; files: string[]; repoFile: string },
  rows: RepoReviewerRow[],
  selfId: string,
): void {
  const e =
    reviewerNameError(f.name) ??
    reviewerInstructionsError(f.instructions, { builtin: false }) ??
    reviewerFilesError(f.files) ??
    repoFileError(f.repoFile, {
      builtin: false,
      others: otherFiles(rows, selfId),
    });
  if (e) throw invalid(e);
}

async function lockRepo(tx: Tx, repoId: string): Promise<void> {
  await tx
    .select({ id: repos.id })
    .from(repos)
    .where(eq(repos.id, repoId))
    .for('update');
}

export async function createReviewer(
  deps: Deps,
  repo: RepoRow,
  body: CreateReviewerBody,
): Promise<ReviewerDto> {
  return withTx(deps.db, async (tx) => {
    await lockRepo(tx, repo.id);
    const rows = await loadRows(tx, repo.id);
    const custom = rows.filter((r) => !isBuiltin(r.reviewerId));
    if (custom.length >= MAX_CUSTOM_REVIEWERS)
      throw new AppError(
        422,
        'too_many_reviewers',
        `A repo can have up to ${MAX_CUSTOM_REVIEWERS} custom reviewers.`,
      );
    const name = body.name.trim();
    const reviewerId = reviewerIdFromName(
      name,
      rows.map((r) => r.reviewerId),
    );
    const repoFile = body.repoFile ?? defaultRepoFile(reviewerId);
    const fields = {
      name,
      instructions: body.instructions,
      files: body.files.map((g) => g.trim()),
      repoFile,
    };
    validateCustom(fields, rows, reviewerId);
    const now = deps.clock.now();
    const [row] = await tx
      .insert(repoReviewers)
      .values({
        repoId: repo.id,
        reviewerId,
        ...fields,
        enabled: body.enabled,
        block: body.block,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    checkWhole([...rows, row!]);
    return toDto(row!);
  });
}

export async function updateReviewer(
  deps: Deps,
  repo: RepoRow,
  reviewerId: string,
  body: UpdateReviewerBody,
): Promise<ReviewerDto> {
  return withTx(deps.db, async (tx) => {
    await lockRepo(tx, repo.id);
    const rows = await loadRows(tx, repo.id);
    const existing = rows.find((r) => r.reviewerId === reviewerId);
    const now = deps.clock.now();

    if (isBuiltin(reviewerId)) {
      const others = Object.entries(body).filter(
        ([k, v]) => k !== 'instructions' && v !== undefined,
      );
      if (others.length > 0)
        throw new AppError(
          422,
          'builtin_reviewer_locked',
          'Only the instructions of a built-in reviewer can be changed.',
        );
      const text = body.instructions ?? existing?.instructions ?? '';
      const e = reviewerInstructionsError(text, { builtin: true });
      if (e) throw invalid(e);
      if (text.trim().length === 0) {
        if (existing)
          await tx
            .delete(repoReviewers)
            .where(eq(repoReviewers.id, existing.id));
        return builtinDto(reviewerId);
      }
      const [row] = await tx
        .insert(repoReviewers)
        .values({
          repoId: repo.id,
          reviewerId,
          name: BUILTIN_NAMES[reviewerId],
          instructions: text,
          enabled: true,
          block: 'block',
          files: [],
          repoFile: BUILTIN_REPO_FILES[reviewerId],
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [repoReviewers.repoId, repoReviewers.reviewerId],
          set: { instructions: text, updatedAt: now },
        })
        .returning();
      checkWhole([...rows.filter((r) => r.reviewerId !== reviewerId), row!]);
      return builtinDto(reviewerId, row);
    }

    if (!existing) throw notFound();
    const next = {
      name: body.name !== undefined ? body.name.trim() : existing.name,
      instructions: body.instructions ?? existing.instructions,
      files:
        body.files !== undefined
          ? body.files.map((g) => g.trim())
          : existing.files,
      repoFile: body.repoFile ?? existing.repoFile,
    };
    validateCustom(next, rows, reviewerId);
    const [row] = await tx
      .update(repoReviewers)
      .set({
        ...next,
        enabled: body.enabled ?? existing.enabled,
        block: body.block ?? existing.block,
        updatedAt: now,
      })
      .where(eq(repoReviewers.id, existing.id))
      .returning();
    checkWhole(rows.map((r) => (r.id === existing.id ? row! : r)));
    return toDto(row!);
  });
}

export async function deleteReviewer(
  deps: Deps,
  repo: RepoRow,
  reviewerId: string,
): Promise<void> {
  await withTx(deps.db, async (tx) => {
    await lockRepo(tx, repo.id);
    const deleted = await tx
      .delete(repoReviewers)
      .where(
        and(
          eq(repoReviewers.repoId, repo.id),
          eq(repoReviewers.reviewerId, reviewerId),
        ),
      )
      .returning({ id: repoReviewers.id });
    if (deleted.length === 0 && !isBuiltin(reviewerId)) throw notFound();
  });
}

export async function getReviewerRepoFile(
  deps: Deps,
  userId: string,
  repo: RepoRow,
  reviewerId: string,
): Promise<ReviewerRepoFileResponse> {
  let repoFile: string;
  if (isBuiltin(reviewerId)) repoFile = BUILTIN_REPO_FILES[reviewerId];
  else {
    const [row] = await deps.db
      .select()
      .from(repoReviewers)
      .where(
        and(
          eq(repoReviewers.repoId, repo.id),
          eq(repoReviewers.reviewerId, reviewerId),
        ),
      );
    if (!row) throw notFound();
    repoFile = row.repoFile;
  }

  let branch = repo.defaultBaseBranch;
  let status: ReviewerRepoFileResponse['status'] = 'error';
  let content: string | null = null;
  try {
    const found = await withGitHub(deps, userId, async (t) => {
      branch ??=
        (await deps.github.getRepo(t, repo.fullName))?.defaultBranch ?? null;
      if (!branch) throw new Error('no default branch');
      return deps.github.getFileContent(t, repo.fullName, repoFile, branch);
    });
    if (found) {
      status = 'found';
      content = Buffer.from(found.content, 'utf8')
        .subarray(0, MAX_REPO_FILE_BYTES)
        .toString('utf8')
        .replace(/\uFFFD+$/, '');
    } else status = 'missing';
  } catch (err) {
    if (err instanceof AppError && err.code === 'github_revoked') throw err;
    deps.logger.warn(
      { err, repoId: repo.id, reviewerId },
      'reviewer repo file fetch failed',
    );
  }

  const web = gitWebUrl(deps.config);
  const b = branch ?? repo.defaultBaseBranch ?? 'HEAD';
  // GitLab keeps a project's pages under `/-/`.
  const gitlab = deps.config.GIT_HOST === 'gitlab';
  const base = `${web}/${repo.fullName}${gitlab ? '/-' : ''}`;
  const file = encodeURIComponent(repoFile);
  return {
    status,
    content,
    viewUrl: `${base}/blob/${b}/${file}`,
    editUrl:
      status === 'found'
        ? `${base}/edit/${b}/${file}`
        : `${base}/new/${b}?${gitlab ? 'file_name' : 'filename'}=${file}`,
  };
}
