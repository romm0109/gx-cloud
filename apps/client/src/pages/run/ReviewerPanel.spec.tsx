import { screen } from '@testing-library/react';
import type { ReviewerResult } from '@graph-execution-cloud/contracts';
import { renderWithProviders } from '../../test/render';
import { isBuiltinReviewer, ReviewerPanel } from './ReviewerPanel';

const custom = {
  id: 'rev_1',
  nodeId: 'n1',
  name: 'Security',
  block: 'advice' as const,
};

function show(props: Partial<Parameters<typeof ReviewerPanel>[0]> = {}) {
  return renderWithProviders(
    <ReviewerPanel
      reviewer={custom}
      builtin={false}
      result={null}
      repo="acme/api"
      multiRepo={false}
      repoSettingsPath="/settings/repos/acme/api"
      {...props}
    />,
  );
}

const result = (r: Partial<ReviewerResult>): ReviewerResult => ({
  id: 'rev_1',
  name: 'Security',
  block: 'advice',
  status: 'reviewed',
  summary: null,
  findings: [],
  ...r,
});

describe('ReviewerPanel', () => {
  it('detects built-ins', () => {
    expect(isBuiltinReviewer('code')).toBe(true);
    expect(isBuiltinReviewer('tester')).toBe(true);
    expect(isBuiltinReviewer('rev_1')).toBe(false);
  });

  it('shows no tag for a built-in', () => {
    show({
      reviewer: { ...custom, id: 'code', name: 'Code review' },
      builtin: true,
    });
    expect(screen.getByRole('heading', { name: 'Code review' })).toBeTruthy();
    expect(screen.queryByText('Advice only')).toBeNull();
    expect(screen.queryByText('Can block')).toBeNull();
  });

  it('tags a custom advice reviewer', () => {
    show();
    expect(screen.getByText('Advice only')).toBeTruthy();
  });

  it('tags a custom blocking reviewer', () => {
    show({ reviewer: { ...custom, block: 'block' } });
    expect(screen.getByText('Can block')).toBeTruthy();
  });

  it('adds the repo name to the title when multi-repo', () => {
    show({ multiRepo: true });
    expect(
      screen.getByRole('heading', { name: 'Security · api' }),
    ).toBeTruthy();
  });

  it('shows no open findings', () => {
    show({ result: result({}) });
    expect(screen.getByText('No open findings')).toBeTruthy();
  });

  it('lists findings with severity and location', () => {
    show({
      result: result({
        summary: 'Two problems',
        findings: [
          {
            id: 'a',
            severity: 'blocker',
            file: 'src/a.ts',
            line: 7,
            description: 'SQL injection',
          },
          {
            id: 'b',
            severity: 'minor',
            file: 'src/b.ts',
            description: 'Naming',
          },
          { id: 'c', severity: 'major', description: 'Missing tests' },
        ],
      }),
    });
    expect(screen.getByText('Two problems')).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(screen.getByText('blocker')).toBeTruthy();
    expect(screen.getByText('major')).toBeTruthy();
    expect(screen.getByText('minor')).toBeTruthy();
    expect(screen.getByText('src/a.ts:7')).toBeTruthy();
    expect(screen.getByText('src/b.ts')).toBeTruthy();
    expect(screen.getByText(/SQL injection/)).toBeTruthy();
  });

  it('shows not needed', () => {
    show({ result: result({ status: 'not_needed' }) });
    expect(screen.getByText('Not needed: no matching files')).toBeTruthy();
  });

  it('shows not performed', () => {
    show({ result: result({ status: 'not_performed' }) });
    expect(screen.getByText('Not performed')).toBeTruthy();
  });

  it('shows Reviewing… for a running node without a result', () => {
    show({ nodeStatus: 'running' });
    expect(screen.getByText('Reviewing…')).toBeTruthy();
  });

  it('shows Waiting otherwise', () => {
    show({ nodeStatus: 'pending' });
    expect(screen.getByText('Waiting')).toBeTruthy();
  });

  it('links to the repo reviewers settings', () => {
    show();
    const link = screen.getByRole('link', {
      name: 'Edit reviewers for acme/api',
    });
    expect(link.getAttribute('href')).toBe(
      '/settings/repos/acme/api#reviewers',
    );
    expect(screen.getByText(/Changes apply to the next run\./)).toBeTruthy();
  });
});
