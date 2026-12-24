import type { RepoReviewerRow } from './reviewers-file.js';
import { buildReviewersFile, checkReviewersFile } from './reviewers-file.js';

let seq = 0;
function row(over: Partial<RepoReviewerRow>): RepoReviewerRow {
  seq++;
  return {
    id: `id-${seq}`,
    repoId: 'r',
    reviewerId: 'x',
    name: 'X',
    instructions: 'do x',
    enabled: true,
    block: 'advice',
    files: [],
    repoFile: 'X_REVIEW.md',
    createdAt: new Date(2026, 0, seq),
    updatedAt: new Date(2026, 0, seq),
    ...over,
  };
}

describe('buildReviewersFile', () => {
  it('is null without rows', () => {
    expect(buildReviewersFile([])).toBeNull();
  });

  it('puts the built-ins first with defaults and fixed fields', () => {
    const file = buildReviewersFile([
      row({ reviewerId: 'code', instructions: 'Use Result types' }),
    ])!;
    expect(file.reviewers).toEqual([
      {
        id: 'code',
        type: 'diff',
        name: 'Code review',
        enabled: true,
        instructions: 'Use Result types',
        repoFile: 'REVIEW.md',
        blockAt: 'major',
      },
      {
        id: 'tester',
        type: 'tester',
        name: 'Live test',
        enabled: true,
        instructions: '',
        repoFile: 'TESTING.md',
        blockAt: 'major',
      },
    ]);
    expect(checkReviewersFile(file)).toBeNull();
  });

  it('maps custom reviewers, ordered by created_at, disabled included', () => {
    const late = row({
      reviewerId: 'late',
      repoFile: 'LATE_REVIEW.md',
      block: 'block',
      files: ['src/**', '!src/gen/**'],
      createdAt: new Date(2026, 5, 1),
    });
    const early = row({
      reviewerId: 'early',
      repoFile: 'EARLY_REVIEW.md',
      enabled: false,
      createdAt: new Date(2026, 4, 1),
    });
    const file = buildReviewersFile([late, early])!;
    expect(file.reviewers.map((r) => r.id)).toEqual([
      'code',
      'tester',
      'early',
      'late',
    ]);
    const [, , e, l] = file.reviewers;
    expect(e).toMatchObject({ enabled: false, blockAt: 'never', type: 'diff' });
    expect('files' in e!).toBe(false);
    expect(l).toMatchObject({
      blockAt: 'major',
      files: ['src/**', '!src/gen/**'],
    });
    expect(Object.keys(l!)).toEqual([
      'id',
      'type',
      'name',
      'enabled',
      'instructions',
      'repoFile',
      'blockAt',
      'files',
    ]);
    expect(checkReviewersFile(file)).toBeNull();
  });

  it('checkReviewersFile returns the engine message for a bad file', () => {
    const file = buildReviewersFile([row({ reviewerId: 'a' })])!;
    file.reviewers[2]!.repoFile = 'not-md';
    expect(checkReviewersFile(file)).toMatch(/invalid reviewers file/);
  });
});
