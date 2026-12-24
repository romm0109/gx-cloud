import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { Run } from '../../data/types';
import { mockFetch, renderWithProviders } from '../../test/render';
import {
  GitHubHoldBanner,
  GITHUB_HOLD_TEXT,
  GITHUB_RETRYING_TEXT,
} from './GitHubHoldBanner';
import { RunMobileSummary } from './RunMobileSummary';
import { runStatusLook } from '../../data/status';

const RUN_ID = 'run_0192f0000000700000000000000000f6';
const HOLD_UNTIL = '2026-11-26T12:00:00.000Z';

const run = (
  status: Run['status'],
  publishing: Run['publishing'] = {
    blocked: true,
    holdUntil: HOLD_UNTIL,
    reason: null,
    repo: null,
    retrying: false,
  },
): Run => ({
  id: RUN_ID,
  title: 'Add audit log',
  status,
  repos: [{ name: 'acme/api', base: 'main' }],
  branch: `gx/${RUN_ID}`,
  autonomy: 'ask',
  subscription: false,
  startedAt: 'Today, 09:41',
  compute: { usedMin: 10, counting: false },
  tasks: [],
  decisions: [],
  prs: [],
  questionIds: [],
  publishing,
});

describe('GitHub banner (run-retry PRD §7.13)', () => {
  it('on waiting_for_github: the text, the date and Reconnect GitHub', () => {
    renderWithProviders(<GitHubHoldBanner run={run('waiting_for_github')} />);
    const banner = screen.getByRole('region', { name: 'GitHub access' });
    expect(banner).toHaveTextContent(GITHUB_HOLD_TEXT);
    expect(GITHUB_HOLD_TEXT).toBe(
      "GitHub access was revoked, so the pull requests can't be opened. Reconnect GitHub, and they'll open by themselves.",
    );
    expect(banner).toHaveTextContent('The run waits until 26 November 2026.');
    expect(
      screen.getByRole('link', { name: 'Reconnect GitHub' }),
    ).toHaveAttribute('href', '/settings#github');
    expect(screen.queryByRole('button', { name: 'Retry publishing' })).toBeNull();
  });

  it('on a live run with blocked publishing: no date', () => {
    renderWithProviders(
      <GitHubHoldBanner
        run={run('running', { blocked: true, holdUntil: null, reason: null, repo: null, retrying: false })}
      />,
    );
    expect(
      screen.getByRole('region', { name: 'GitHub access' }),
    ).not.toHaveTextContent('The run waits until');
  });

  it('is hidden when publishing is not blocked', () => {
    renderWithProviders(
      <GitHubHoldBanner
        run={run('running', { blocked: false, holdUntil: null, reason: null, repo: null, retrying: false })}
      />,
    );
    expect(screen.queryByRole('region', { name: 'GitHub access' })).toBeNull();
  });

  it('while opening PRs with a retrying publish: "GitHub is having trouble, retrying", no Reconnect or Retry', () => {
    renderWithProviders(
      <GitHubHoldBanner
        run={run('opening_prs', { blocked: false, holdUntil: null, reason: null, repo: null, retrying: true })}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent(
      'GitHub is having trouble, retrying',
    );
    expect(GITHUB_RETRYING_TEXT).toBe('GitHub is having trouble, retrying');
    expect(screen.queryByRole('link', { name: 'Reconnect GitHub' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
  });

  it('shows nothing for a retrying publish while the run still builds', () => {
    renderWithProviders(
      <GitHubHoldBanner
        run={run('running', { blocked: false, holdUntil: null, reason: null, repo: null, retrying: true })}
      />,
    );
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('waiting for GitHub wins over retrying: Reconnect GitHub', () => {
    renderWithProviders(
      <GitHubHoldBanner
        run={run('waiting_for_github', { blocked: true, holdUntil: HOLD_UNTIL, reason: null, repo: null, retrying: true })}
      />,
    );
    expect(screen.getByRole('link', { name: 'Reconnect GitHub' })).toBeInTheDocument();
    expect(screen.queryByText('GitHub is having trouble, retrying')).toBeNull();
  });

  it('shows on the phone summary, with the "Waiting for GitHub" pill', () => {
    renderWithProviders(
      <RunMobileSummary
        run={run('waiting_for_github')}
        look={runStatusLook('waiting_for_github')}
        questions={[]}
      />,
    );
    expect(
      screen.getByRole('region', { name: 'GitHub access' }),
    ).toHaveTextContent(GITHUB_HOLD_TEXT);
    expect(screen.getAllByText('Waiting for GitHub').length).toBeGreaterThan(0);
  });
});

describe('GitHub banner: lost access to a repo (R4.5)', () => {
  const lost = (status: Run['status'] = 'waiting_for_github') =>
    run(status, {
      blocked: true,
      holdUntil: HOLD_UNTIL,
      reason: 'repo_access_lost',
      repo: 'acme/api',
      retrying: false,
    });
  const SENTENCE = 'We lost access to acme/api. Restore access within 7 days to get your PRs.';

  it('names the repo (in mono) and offers Try again instead of Reconnect GitHub', () => {
    renderWithProviders(<GitHubHoldBanner run={lost()} />);
    const banner = screen.getByRole('region', { name: 'GitHub access' });
    expect(banner).toHaveTextContent(SENTENCE);
    expect(banner).not.toHaveTextContent(GITHUB_HOLD_TEXT);
    expect(screen.getByText('acme/api')).toHaveClass('mono');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(screen.queryByRole('link', { name: 'Reconnect GitHub' })).toBeNull();
  });

  it('Try again posts to retry-github and shows the error inline while access is still lost', async () => {
    const fetch = mockFetch({
      [`POST /api/v1/runs/${RUN_ID}/retry-github`]: () => ({
        status: 409,
        body: { error: { code: 'repo_access_lost', message: SENTENCE } },
      }),
    });
    renderWithProviders(<GitHubHoldBanner run={lost()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(SENTENCE);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((fetch.mock.calls[0]![1] as RequestInit).method).toBe('POST');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled(),
    );
  });

  it('after the 7-day end, drops the 7-day promise and still offers Try again', () => {
    renderWithProviders(<GitHubHoldBanner run={lost('partial')} />);
    const banner = screen.getByRole('region', { name: 'GitHub access' });
    expect(banner).toHaveTextContent('We lost access to acme/api. Restore access to get your PRs.');
    expect(banner).not.toHaveTextContent('within 7 days');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
  });

  it('a github_revoked hold keeps the existing text and Reconnect GitHub', () => {
    renderWithProviders(
      <GitHubHoldBanner
        run={run('waiting_for_github', {
          blocked: true,
          holdUntil: HOLD_UNTIL,
          reason: 'github_revoked',
          repo: null,
          retrying: false,
        })}
      />,
    );
    expect(screen.getByRole('region', { name: 'GitHub access' })).toHaveTextContent(GITHUB_HOLD_TEXT);
    expect(screen.getByRole('link', { name: 'Reconnect GitHub' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});
