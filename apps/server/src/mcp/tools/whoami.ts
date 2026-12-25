import {
  WhoamiInput,
  type WhoamiOutput,
} from '@graph-execution-cloud/contracts';
import { toApiId } from '@graph-execution-cloud/shared';
import { getCredentials } from '../../modules/credentials/service.js';
import { effectiveProvider } from '../../modules/runs/provider.js';
import { defineTool } from '../tool.js';

export const whoamiTool = defineTool({
  name: 'whoami',
  description:
    'Check that gx Cloud is connected and see which account this API key belongs to.',
  inputSchema: WhoamiInput,
  async handler(_args, { deps, user }): Promise<WhoamiOutput> {
    const { defaultAccessMode } = await getCredentials(deps.db, user.id);
    return {
      userId: toApiId('usr', user.id),
      email: user.email,
      emailVerified: user.emailVerifiedAt !== null,
      defaultProvider: effectiveProvider(deps.config, user),
      providers: {
        claude: { hasKey: defaultAccessMode.claude === 'api_key' },
        codex: { hasKey: defaultAccessMode.codex === 'api_key' },
      },
    };
  },
});
