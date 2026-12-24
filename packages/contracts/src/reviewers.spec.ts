import { describe, expect, it } from 'vitest';
import {
  CreateReviewerBody,
  defaultRepoFile,
  repoFileError,
  reviewerFilesError,
  reviewerGlobError,
  reviewerIdFromName,
  reviewerInstructionsError,
  reviewerNameError,
  reviewerNodeId,
} from './reviewers.js';

describe('reviewerIdFromName', () => {
  it('slugs, dedupes, avoids reserved and cuts', () => {
    expect(reviewerIdFromName('Security', [])).toBe('security');
    expect(reviewerIdFromName('Security', ['security'])).toBe('security-2');
    expect(reviewerIdFromName('Fixer', [])).toBe('fixer-2');
    expect(reviewerIdFromName('!!!', [])).toBe('reviewer-2');
    expect(reviewerIdFromName('a'.repeat(50), [])).toBe('a'.repeat(32));
  });
});

describe('helpers', () => {
  it('defaultRepoFile and node ids', () => {
    expect(defaultRepoFile('security')).toBe('SECURITY_REVIEW.md');
    expect(defaultRepoFile('a-b')).toBe('A_B_REVIEW.md');
    expect(reviewerNodeId('code')).toBe('@reviewer');
    expect(reviewerNodeId('tester')).toBe('@tester');
    expect(reviewerNodeId('security')).toBe('@security');
  });
  it('repoFile rules', () => {
    expect(repoFileError('SEC.md', { builtin: false, others: [] })).toBeNull();
    expect(repoFileError('review.md', { builtin: false, others: [] })).not.toBeNull();
    expect(repoFileError('REVIEW.md', { builtin: true, others: [] })).toBeNull();
    expect(repoFileError('Sec.md', { builtin: false, others: ['SEC.md'] })).not.toBeNull();
    expect(repoFileError('a/b.md', { builtin: false, others: [] })).not.toBeNull();
  });
  it('glob rules', () => {
    expect(reviewerGlobError('src/**')).toBeNull();
    expect(reviewerGlobError('!src/gen/**')).toBeNull();
    expect(reviewerGlobError('src/[a]')).not.toBeNull();
    expect(reviewerGlobError('')).not.toBeNull();
    expect(reviewerFilesError(Array(20).fill('a'))).toBeNull();
    expect(reviewerFilesError(Array(21).fill('a'))).not.toBeNull();
  });
  it('name and instructions limits', () => {
    expect(reviewerNameError('  ')).not.toBeNull();
    expect(reviewerNameError('a'.repeat(60))).toBeNull();
    expect(reviewerNameError('a'.repeat(61))).not.toBeNull();
    expect(reviewerInstructionsError(' ', { builtin: false })).not.toBeNull();
    expect(reviewerInstructionsError('', { builtin: true })).toBeNull();
    expect(reviewerInstructionsError('a'.repeat(20001), { builtin: true })).not.toBeNull();
  });
  it('body defaults', () => {
    expect(CreateReviewerBody.parse({ name: 'x', instructions: 'y' })).toEqual({
      name: 'x',
      instructions: 'y',
      enabled: true,
      block: 'advice',
      files: [],
    });
  });
});
