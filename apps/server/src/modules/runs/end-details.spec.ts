import {
  endDetailFor,
  formatLimit,
  seqList,
  type EndDetailContext,
} from './end-details.js';

const ctx = (c: Partial<EndDetailContext> = {}): EndDetailContext => ({
  status: 'cancelled',
  merged: 0,
  notDone: [],
  dropped: [],
  ...c,
});

describe('endDetailFor', () => {
  it('explains running out of hours', () => {
    expect(endDetailFor('out_of_hours', ctx())).toBe(
      'You ran out of working hours, so the run saved its work and stopped. Finished work is in the pull requests. Need more hours? Email graphexecution@gmail.com. You can resume the run within 30 days.',
    );
  });

  it('explains an AI provider outage and lost repo access', () => {
    expect(endDetailFor('ai_unavailable', ctx({ status: 'partial' }))).toBe(
      "The AI provider couldn't be reached for an hour, so the run stopped. Finished work is in the pull requests. You can resume the run within 7 days.",
    );
    expect(
      endDetailFor('repo_access_lost', ctx({ status: 'failed', repo: 'acme/web' })),
    ).toBe("Access to acme/web wasn't restored within 7 days.");
    expect(endDetailFor('repo_access_lost', ctx({ status: 'failed' }))).toBe(
      "Access to the repo wasn't restored within 7 days.",
    );
  });

  it('ai_unavailable with the reset time: in the user\'s time zone, with the date when not today', () => {
    const now = new Date('2026-12-02T10:00:00Z');
    const reset = (at: string, timezone?: string) =>
      endDetailFor(
        'ai_unavailable',
        ctx({ aiResetsAt: new Date(at), timezone, now }),
      );
    expect(reset('2026-12-02T14:30:00Z', 'Europe/Berlin')).toBe(
      "The AI provider's usage limit was reached, and it resets at 15:30. Finished work is in the pull requests. Resume the run after that, within 7 days.",
    );
    // Another day in the user's zone: 23:30 UTC is already 3 December in Berlin.
    expect(reset('2026-12-02T23:30:00Z', 'Europe/Berlin')).toBe(
      "The AI provider's usage limit was reached, and it resets at 00:30 on 3 December. Finished work is in the pull requests. Resume the run after that, within 7 days.",
    );
    // No zone, or an unknown one: UTC.
    expect(reset('2026-12-04T09:00:00Z')).toContain('resets at 09:00 on 4 December.');
    expect(reset('2026-12-02T09:00:00Z', 'Mars/Olympus')).toContain('resets at 09:00.');
    // Without a reset time: the outage text.
    expect(endDetailFor('ai_unavailable', ctx({ now }))).toBe(
      "The AI provider couldn't be reached for an hour, so the run stopped. Finished work is in the pull requests. You can resume the run within 7 days.",
    );
  });

  it('says each end exactly', () => {
    expect(endDetailFor('internal_error', ctx({ status: 'failed' }))).toBe(
      "Failed: this was our fault. You weren't charged.",
    );
    expect(
      endDetailFor('internal_error', ctx({ status: 'failed', cause: 'Disk full.' })),
    ).toBe("Failed: this was our fault. You weren't charged. Disk full.");
    expect(
      endDetailFor(
        'setup_failed',
        ctx({ status: 'failed', setupCommand: 'pnpm install', logTail: 'boom' }),
      ),
    ).toBe(
      "Your repo doesn't install or build here: `pnpm install` failed. Add `.gx/setup.json` with working commands. You weren't charged.\nboom",
    );
    expect(
      endDetailFor('setup_failed', ctx({ status: 'failed', setupCommand: 'pnpm install' })),
    ).toBe(
      "Your repo doesn't install or build here: `pnpm install` failed. Add `.gx/setup.json` with working commands. You weren't charged.",
    );
    expect(endDetailFor('compute_limit', ctx({ status: 'partial' }))).toBe(
      "Today's working hours ran out. Finished work is in the pull requests.",
    );
    expect(endDetailFor('approval_expired', ctx())).toBe(
      "The plan wasn't approved in time. You weren't charged.",
    );
    expect(endDetailFor('sign_in_timeout', ctx())).toBe(
      "Nobody signed in within 30 minutes. You weren't charged.",
    );
    expect(endDetailFor('user_cancelled', ctx())).toBe(
      'You cancelled this run.',
    );
    expect(endDetailFor('github_revoked', ctx())).toBe(
      "GitHub access wasn't reconnected within 7 days.",
    );
  });

  it('shows only the last 50 lines of a failed setup', () => {
    const log = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join('\n');
    const out = endDetailFor('setup_failed', ctx({ status: 'failed', logTail: log }))!;
    const lines = out.split('\n');
    expect(lines).toHaveLength(51);
    expect(lines[1]).toBe('line 31');
    expect(lines[50]).toBe('line 80');
  });

  it('a partly done run names a failing test case (PRD 7.4)', () => {
    const reasons = ['Test case TP-2 failed: List items (got 500)'];
    expect(endDetailFor(null, ctx({ status: 'partial', merged: 2, notDoneReasons: reasons }))).toBe(
      'Test case TP-2 failed: List items (got 500). The work is in a draft PR.',
    );
    expect(endDetailFor(null, ctx({ status: 'partial', merged: 1, notDone: [2], notDoneReasons: ['Test case TP-1 failed: Pay'] }))).toBe(
      "Task #2 wasn't finished. Test case TP-1 failed: Pay. The finished work is in a draft PR.",
    );
    // A joint failure leaves every repo not done with the same reason: it is named once.
    const joint = 'Test case TP-3 failed: Checkout';
    expect(endDetailFor(null, ctx({ status: 'partial', merged: 2, notDoneReasons: [joint, joint] }))).toBe(
      'Test case TP-3 failed: Checkout. The work is in a draft PR.',
    );
  });

  it('a done run needs none', () => {
    expect(endDetailFor(null, ctx({ status: 'done' }))).toBeNull();
  });

  it('formats lists and limits', () => {
    expect(seqList([3, 1, 2])).toBe('#1, #2 and #3');
    expect(formatLimit(90 * 60_000)).toBe('1 h 30 min');
    expect(formatLimit(45 * 60_000)).toBe('45 min');
  });
});
