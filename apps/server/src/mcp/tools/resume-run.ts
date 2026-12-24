import {
  ResumeRunInput,
  type RunStatus,
} from '@graph-execution-cloud/contracts';
import { resumeRun } from '../../modules/runs/resume.js';
import { defineTool } from '../tool.js';

export const resumeRunTool = defineTool({
  name: 'resume_run',
  description:
    'Resume a gx Cloud run that was cancelled (by the user, or because the AI provider stayed unavailable), within 7 days of the cancel. Same run, free: it picks up from its ' +
    'saved work, and its draft pull requests become ready as their slices pass. Answers 409 not_resumable when the run ' +
    "isn't cancelled, was cancelled more than 7 days ago, or has no saved work to resume. Like start_run, it fails with " +
    "`active_run_limit` when the plan's active runs are all in use and `no_hours` when the user has no working hours left (they can email for more). " +
    'It also fails like start_run when GitHub is not connected (`github_not_connected`, `github_revoked`) or the API key the run uses is gone (`claude_access_missing`, `codex_access_missing`): the user fixes it in Settings, then call resume_run again. ' +
    'With under 1 hour of working time left the call fails with `low_hours`: ask the user, and only if they want to go ahead, call resume_run again with `acceptLowHours: true`.',
  inputSchema: ResumeRunInput,
  async handler(
    args,
    { deps, user },
  ): Promise<{ run: { id: string; status: RunStatus } }> {
    const run = await resumeRun(deps, user.id, args.runId, {
      acceptLowHours: args.acceptLowHours,
    });
    return { run: { id: run.id, status: run.status } };
  },
});
