import {
  GetRunStatusInput,
  type RunStatusForAgent,
} from '@graph-execution-cloud/contracts';
import { getRunStatusForAgent } from '../../modules/runs/service.js';
import { defineTool } from '../tool.js';

export const getRunStatusTool = defineTool({
  name: 'get_run_status',
  description:
    'Get the status of a gx Cloud run: its provider ("claude" or "codex"), phase, progress, pull requests, the sign-in link when one is needed, and what to do next. ' +
    'A run split into stacked slices lists them in `slices` (each with its parent slice, its state and its PR in each repo it touches); `slices` is null otherwise. ' +
    'The answer\'s `slicePrs` and `prSize` are the values the run started with (whether its work is split into stacked PRs, and how big they are). ' +
    'When `signIn.url` is set on a run using a Claude subscription, show that link to the user, ask them to sign in and paste the code they get, ' +
    'then send the code with submit_sign_in_code. ' +
    'On a run using a Codex (ChatGPT) subscription, `signIn.userCode` is set too: show the link and that code, and ask the user to sign in with their ChatGPT account and enter the code there. ' +
    'A Codex run takes no code back: it continues by itself once they have signed in, and the link and code may change, so show the newest ones. ' +
    'When `signIn` is set but its url is null, the link is being prepared: call again in a few seconds.',
  inputSchema: GetRunStatusInput,
  async handler(args, { deps, user }): Promise<{ run: RunStatusForAgent }> {
    return { run: await getRunStatusForAgent(deps, user.id, args.runId) };
  },
});
