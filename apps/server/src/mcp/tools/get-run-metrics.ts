import {
  GetRunMetricsInput,
  type GetRunMetricsResponse,
} from '@graph-execution-cloud/contracts';
import { getRunMetrics } from '../../modules/metrics/service.js';
import { defineTool } from '../tool.js';

export const getRunMetricsTool = defineTool({
  name: 'get_run_metrics',
  description:
    'Get the measurements of a gx Cloud run, for evaluating it: wall-clock and working time per step, slice and task; ' +
    'token usage (input, output, cache, cost) of every agent call, summed per task, slice, role and model; ' +
    'every merge with its conflicted files and whether the conflict was resolved; the planned slices and tasks with the files each changed; ' +
    'every escalation, question, decision, retry and give-up with who decided and why; and the outcome (status, PRs, head commits, test plan verdicts). ' +
    'The answer is raw data (`schemaVersion` 1); `gaps` lists what could not be measured for this run. ' +
    'Works while the run is active (the numbers only grow) and after it ended.',
  inputSchema: GetRunMetricsInput,
  async handler(args, { deps, user }): Promise<GetRunMetricsResponse> {
    return { metrics: await getRunMetrics(deps, user.id, args.runId) };
  },
});
