import {
  ListRunsInput,
  type RunSummary,
} from '@graph-execution-cloud/contracts';
import { listRuns } from '../../modules/runs/service.js';
import { defineTool } from '../tool.js';

export const listRunsTool = defineTool({
  name: 'list_runs',
  description:
    'List your gx Cloud runs, newest first, each with its provider ("claude" or "codex"). Filter by "active", "needs" (waiting for your answer), "finished" or "all" (default).',
  inputSchema: ListRunsInput,
  async handler(args, { deps, user }): Promise<{ runs: RunSummary[] }> {
    return {
      runs: await listRuns(
        deps,
        user.id,
        args.filter ?? 'all',
        args.limit ?? 10,
      ),
    };
  },
});
