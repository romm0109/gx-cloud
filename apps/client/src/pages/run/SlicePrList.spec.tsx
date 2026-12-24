import { screen } from '@testing-library/react';
import { vi } from 'vitest';
import type { Run } from '../../data/types';
import { renderWithProviders } from '../../test/render';
import { RunStateCard } from './RunStateCard';

const RUN_ID = 'run_0192f0000000700000000000000000d4';

const run = (): Run => ({
  id: RUN_ID,
  title: 'Sliced',
  status: 'done',
  repos: [{ name: 'acme/api', base: 'main' }],
  branch: '',
  autonomy: 'ask',
  subscription: false,
  startedAt: 'Today, 09:41',
  compute: { usedMin: 10, counting: false },
  tasks: [],
  decisions: [],
  prs: [1, 2, 3].map((slice) => ({
    repo: 'acme/api',
    number: 40 + slice,
    url: `https://github.com/acme/api/pull/${40 + slice}`,
    status: 'ready' as const,
    slice,
  })),
  questionIds: [],
  end: {
    reason: null,
    detail: null,
    refunded: false,
    notDone: [],
    dropped: [],
  },
});

describe('slice PR list', () => {
  it('keys slice PRs of one repo uniquely and numbers them (n/N)', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    renderWithProviders(<RunStateCard run={run()} />, {
      route: `/runs/${RUN_ID}`,
      path: '/runs/:runId',
    });
    for (const t of ['(1/3)', '(2/3)', '(3/3)'])
      expect(screen.getByText(t, { exact: false })).toBeTruthy();
    expect(
      error.mock.calls.filter((c) => String(c[0]).includes('same key')),
    ).toEqual([]);
    error.mockRestore();
  });
});
