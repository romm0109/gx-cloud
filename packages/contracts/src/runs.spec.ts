import { describe, expect, it } from 'vitest';
import {
  ACTIVE_RUN_STATUSES,
  END_REASONS,
  ENDED_RUN_STATUSES,
  RUN_STATUSES,
  RunRepoView,
} from './runs.js';

describe('run statuses', () => {
  it('pins the 14 statuses', () => {
    expect([...RUN_STATUSES]).toEqual([
      'queued',
      'starting',
      'signing_in',
      'setting_up',
      'planning',
      'waiting_for_you',
      'running',
      'recovering',
      'opening_prs',
      'waiting_for_github',
      'done',
      'partial',
      'cancelled',
      'failed',
    ]);
  });

  it('splits them into active, waiting and ended', () => {
    expect([...ACTIVE_RUN_STATUSES]).toEqual(RUN_STATUSES.slice(0, 9));
    expect([...ENDED_RUN_STATUSES]).toEqual(RUN_STATUSES.slice(10));
  });

  it('pins the end reasons', () => {
    expect([...END_REASONS]).toEqual([
      'compute_limit',
      'user_cancelled',
      'sign_in_timeout',
      'approval_expired',
      'github_revoked',
      'setup_failed',
      'internal_error',
      'account_deleted',
      'ai_unavailable',
      'repo_access_lost',
      'out_of_hours',
    ]);
  });
});

describe('RunRepoView reviewers', () => {
  it('parses reviewers, results and the settings path', () => {
    const view = RunRepoView.parse({
      fullName: 'acme/api',
      baseBranch: 'main',
      headBranch: 'gx/run_1',
      prNumber: null,
      prUrl: null,
      prState: null,
      position: 0,
      engineGraph: null,
      reviewers: [
        { id: 'code', nodeId: '@reviewer', name: 'Code review', block: 'block' },
      ],
      reviewResults: [
        {
          id: 'code',
          name: 'Code review',
          block: 'block',
          status: 'reviewed',
          summary: null,
          findings: [],
        },
      ],
      repoSettingsPath: '/settings/repos/acme/api',
    });
    expect(view.reviewers[0]!.nodeId).toBe('@reviewer');
    expect(view.reviewResults).toHaveLength(1);
    expect(view.repoSettingsPath).toBe('/settings/repos/acme/api');
  });
});
