import { SubmitSignInCodeInput } from '@graph-execution-cloud/contracts';
import { submitSignInCode } from '../../modules/sign-in/service.js';
import { defineTool } from '../tool.js';

export const submitSignInCodeTool = defineTool({
  name: 'submit_sign_in_code',
  description:
    'Send the code from the Claude sign-in page to a gx Cloud run that is waiting for sign-in (phase "Waiting for sign-in"). ' +
    'Get the sign-in link from get_run_status, show it to the user, ask them to sign in and paste the code here. ' +
    'Returns once the run accepted the code. The code is used once, and kept encrypted only until the run takes it (at most 10 minutes). ' +
    'Only for Claude runs: a Codex run signs in with a device code the user enters on the OpenAI page from get_run_status, takes no code here, and answers 400 no_code_needed.',
  inputSchema: SubmitSignInCodeInput,
  async handler(args, { deps, user }): Promise<{ ok: true; message: string }> {
    // Never log `args`: it holds the sign-in code.
    return submitSignInCode(deps, user.id, args.runId, args.code);
  },
});
