import {
  BUILTIN_NAMES,
  BUILTIN_REPO_FILES,
} from '@graph-execution-cloud/contracts';
import type { repoReviewers } from '@graph-execution-cloud/db';
import { parseReviewers } from 'graph-execution/api';

export type RepoReviewerRow = typeof repoReviewers.$inferSelect;

export interface EngineReviewer {
  id: string;
  type: 'diff' | 'tester';
  name: string;
  enabled: boolean;
  instructions: string;
  repoFile: string;
  blockAt: 'major' | 'never';
  files?: string[];
}
export interface EngineReviewersFile {
  reviewers: EngineReviewer[];
}

/** The engine reviewers file of a repo, or null when it has no reviewer rows (the engine then uses its built-ins). */
export function buildReviewersFile(
  rows: RepoReviewerRow[],
): EngineReviewersFile | null {
  if (rows.length === 0) return null;
  const code = rows.find((r) => r.reviewerId === 'code');
  const tester = rows.find((r) => r.reviewerId === 'tester');
  const custom = rows
    .filter((r) => r.reviewerId !== 'code' && r.reviewerId !== 'tester')
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return {
    reviewers: [
      {
        id: 'code',
        type: 'diff',
        name: BUILTIN_NAMES.code,
        enabled: true,
        instructions: code?.instructions ?? '',
        repoFile: BUILTIN_REPO_FILES.code,
        blockAt: 'major',
      },
      {
        id: 'tester',
        type: 'tester',
        name: BUILTIN_NAMES.tester,
        enabled: true,
        instructions: tester?.instructions ?? '',
        repoFile: BUILTIN_REPO_FILES.tester,
        blockAt: 'major',
      },
      ...custom.map((r): EngineReviewer => {
        const base: EngineReviewer = {
          id: r.reviewerId,
          type: 'diff',
          name: r.name,
          enabled: r.enabled,
          instructions: r.instructions,
          repoFile: r.repoFile,
          blockAt: r.block === 'block' ? 'major' : 'never',
        };
        return r.files.length > 0 ? { ...base, files: r.files } : base;
      }),
    ],
  };
}

/** The engine's error message for a reviewers file, or null when it accepts it. */
export function checkReviewersFile(file: EngineReviewersFile): string | null {
  try {
    parseReviewers(file, 'reviewers');
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
