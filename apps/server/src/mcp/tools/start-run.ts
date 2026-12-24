import {
  StartRunInput,
  type RunStatusForAgent,
} from '@graph-execution-cloud/contracts';
import { parse } from '../../lib/validate.js';
import { startRunForAgent } from '../../modules/runs/service.js';
import { defineTool } from '../tool.js';

export const startRunTool = defineTool({
  name: 'start_run',
  description:
    "Start a gx Cloud run that builds a PRD in 1–7 GitHub repos and splits the work into stacked pull requests per the user's settings. Pass the PRD's full text. " +
    'Optional `slicePrs` (false = one pull request per repo for the whole feature) and `prSize` ("bigger" or "smaller"): pass them only when the user asks for one PR, stacked PRs, or bigger or smaller PRs for this run; otherwise leave them out and the user\'s settings apply. `prSize` is ignored when `slicePrs` is false. ' +
    'Optional `provider`: the coding agent the run works with, "claude" (Claude Code) or "codex" (Codex); the user\'s default provider when not given. ' +
    'The answer\'s `provider` says which one the run uses. ' +
    'Optional `models` (`{ strong?, light? }`, model ids of the run\'s provider): this run\'s strong and light models instead of the user\'s settings; pass it only when asked to run with specific models. An unknown model fails with `model_unavailable`. ' +
    'It fails with `no_hours` when the user has no working hours left (they can email for more). With under 1 hour of working time left it fails with `low_hours`: ask the user, and only if they want to go ahead, call start_run again with `acceptLowHours: true`.',
  inputSchema: StartRunInput.shape,
  async handler(args, { deps, user }): Promise<{ run: RunStatusForAgent }> {
    // The raw shape checks each field; the full schema also checks that repos are unique.
    const input = parse(StartRunInput, args);
    return { run: await startRunForAgent(deps, user, input) };
  },
});
