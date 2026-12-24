import { CRONTAB } from './crontab.js';
import { JOB_NAMES } from './jobs.js';
import { handlers } from './task-list.js';

describe('CRONTAB', () => {
  it('schedules the upkeep jobs (UTC): orphans and repo access hourly, the GitHub check and the purge daily', () => {
    expect(CRONTAB).toEqual(
      expect.arrayContaining([
        '0 * * * * clean_orphan_sandboxes',
        '17 3 * * * check_github_access',
        '41 * * * * check_repo_access',
        '37 3 * * * purge_old_data',
        '* * * * * sign_in_codes_cleanup',
      ]),
    );
  });

  it('every scheduled job and every job name has a handler', () => {
    for (const line of CRONTAB) {
      const name = line.trim().split(/\s+/)[5]!;
      expect(handlers[name as keyof typeof handlers], name).toBeTypeOf(
        'function',
      );
    }
    for (const name of JOB_NAMES)
      expect(handlers[name], name).toBeTypeOf('function');
  });
});
