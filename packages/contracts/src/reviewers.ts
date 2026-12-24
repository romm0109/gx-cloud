import { z } from 'zod';

export const BUILTIN_REVIEWER_IDS = ['code', 'tester'] as const;
export type BuiltinReviewerId = (typeof BUILTIN_REVIEWER_IDS)[number];
export const BUILTIN_REPO_FILES = {
  code: 'REVIEW.md',
  tester: 'TESTING.md',
} as const;
export const BUILTIN_NAMES = {
  code: 'Code review',
  tester: 'Live test',
} as const;
export const MAX_CUSTOM_REVIEWERS = 5;
export const MAX_REVIEWER_INSTRUCTIONS = 20000;
export const MAX_REVIEWER_NAME = 60;
export const MAX_REVIEWER_FILE_GLOBS = 20;
export const RESERVED_REVIEWER_IDS = [
  'code',
  'tester',
  'reviewer',
  'fixer',
  'gate',
  'gate-fixer',
  'merge',
  'human',
  'validate',
] as const;

export const ReviewerBlock = z.enum(['advice', 'block']);
export type ReviewerBlock = z.infer<typeof ReviewerBlock>;

export const ReviewerDto = z.object({
  id: z.string(),
  builtin: z.boolean(),
  name: z.string(),
  instructions: z.string(),
  defaultInstructions: z.string().nullable(),
  customized: z.boolean(),
  enabled: z.boolean(),
  block: ReviewerBlock,
  files: z.array(z.string()),
  repoFile: z.string(),
  createdAt: z.string().nullable(),
});
export type ReviewerDto = z.infer<typeof ReviewerDto>;

export const ListReviewersResponse = z.object({ items: z.array(ReviewerDto) });
export type ListReviewersResponse = z.infer<typeof ListReviewersResponse>;

export const CreateReviewerBody = z.object({
  name: z.string(),
  instructions: z.string(),
  enabled: z.boolean().default(true),
  block: ReviewerBlock.default('advice'),
  files: z.array(z.string()).default([]),
  repoFile: z.string().optional(),
});
export type CreateReviewerBody = z.infer<typeof CreateReviewerBody>;

export const UpdateReviewerBody = z.object({
  name: z.string().optional(),
  instructions: z.string().optional(),
  enabled: z.boolean().optional(),
  block: ReviewerBlock.optional(),
  files: z.array(z.string()).optional(),
  repoFile: z.string().optional(),
});
export type UpdateReviewerBody = z.infer<typeof UpdateReviewerBody>;

export const ReviewerRepoFileResponse = z.object({
  status: z.enum(['found', 'missing', 'error']),
  content: z.string().nullable(),
  viewUrl: z.string(),
  editUrl: z.string(),
});
export type ReviewerRepoFileResponse = z.infer<typeof ReviewerRepoFileResponse>;

/* ---------------- Results ---------------- */

export const ReviewFinding = z.object({
  id: z.string(),
  severity: z.enum(['blocker', 'major', 'minor']),
  file: z.string().optional(),
  line: z.number().int().optional(),
  description: z.string(),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

export const ReviewerResult = z.object({
  id: z.string(),
  name: z.string(),
  block: ReviewerBlock,
  status: z.enum(['reviewed', 'not_needed', 'not_performed']),
  summary: z.string().nullable(),
  findings: z.array(ReviewFinding).max(50),
});
export type ReviewerResult = z.infer<typeof ReviewerResult>;

/* ---------------- Shared rules ---------------- */

export function reviewerNameError(name: string): string | null {
  const n = name.trim();
  if (n.length < 1) return 'Enter a name.';
  if (n.length > MAX_REVIEWER_NAME)
    return `The name can be at most ${MAX_REVIEWER_NAME} characters.`;
  return null;
}

export function reviewerInstructionsError(
  text: string,
  opts: { builtin: boolean },
): string | null {
  if (!opts.builtin && text.trim().length === 0)
    return 'Enter the instructions.';
  if (text.length > MAX_REVIEWER_INSTRUCTIONS)
    return `The instructions can be at most ${MAX_REVIEWER_INSTRUCTIONS} characters.`;
  return null;
}

export function reviewerGlobError(glob: string): string | null {
  const g = glob.trim();
  const body = g.startsWith('!') ? g.slice(1) : g;
  if (body.length === 0) return 'A pattern can’t be empty.';
  if (/[[\]{}()!]/.test(body))
    return 'Only *, ** and ? are allowed in a pattern, with ! as a prefix.';
  return null;
}

export function reviewerFilesError(files: string[]): string | null {
  if (files.length > MAX_REVIEWER_FILE_GLOBS)
    return `At most ${MAX_REVIEWER_FILE_GLOBS} patterns.`;
  for (const f of files) {
    const e = reviewerGlobError(f);
    if (e) return e;
  }
  return null;
}

export function repoFileError(
  file: string,
  opts: { builtin: boolean; others: string[] },
): string | null {
  if (!/^[A-Za-z0-9._-]+\.md$/.test(file))
    return 'Use a file name like SECURITY_REVIEW.md, in the repo root.';
  const lower = file.toLowerCase();
  if (
    !opts.builtin &&
    Object.values(BUILTIN_REPO_FILES).some((f) => f.toLowerCase() === lower)
  )
    return `${file} is used by a built-in reviewer.`;
  if (opts.others.some((o) => o.toLowerCase() === lower))
    return 'Another reviewer already uses this file.';
  return null;
}

export function reviewerIdFromName(name: string, taken: string[]): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
      .replace(/-+$/g, '') || 'reviewer';
  const used = new Set<string>([...taken, ...RESERVED_REVIEWER_IDS]);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const id = `${base}-${n}`;
    if (!used.has(id)) return id;
  }
}

export function defaultRepoFile(id: string): string {
  return `${id.toUpperCase().replace(/-/g, '_')}_REVIEW.md`;
}

export function reviewerNodeId(id: string): string {
  if (id === 'code') return '@reviewer';
  if (id === 'tester') return '@tester';
  return `@${id}`;
}
