import {
  CancelRunInput,
  type PrView,
  type RunStatus,
} from '@graph-execution-cloud/contracts';
import { cancelRun } from '../../modules/runs/cancel.js';
import { defineTool } from '../tool.js';

export const cancelRunTool = defineTool({
  name: 'cancel_run',
  description:
    'Cancel a run. Finished work is published (a draft PR for unfinished work) and the run ends Cancelled. ' +
    'A cancelled run can be resumed for 7 days with resume_run.',
  inputSchema: CancelRunInput,
  async handler(
    args,
    { deps, user },
  ): Promise<{ status: RunStatus; endDetail: string | null; prs: PrView[] }> {
    const run = await cancelRun(deps, user.id, args.runId);
    return {
      status: run.status,
      endDetail: run.end?.detail ?? run.endDetail,
      prs: run.prs,
    };
  },
});
