import {
  WhoamiInput,
  type WhoamiOutput,
} from '@graph-execution-cloud/contracts';
import { toApiId } from '@graph-execution-cloud/shared';
import {
  limitsFor,
  limitsView,
  planLabel,
  planOf,
} from '../../modules/usage/limits.js';
import { balanceOf, type Balance } from '../../modules/usage/balance.js';
import { formatCompute } from '../../modules/deadlines/compute.js';
import { getCredentials } from '../../modules/credentials/service.js';
import { effectiveProvider } from '../../modules/runs/provider.js';
import { defineTool } from '../tool.js';

/** `10 h of working time left · 3 runs at once (free trial)`; null for internal accounts. */
function hoursText(balance: Balance | null, activeRuns: number): string | null {
  if (!balance) return null;
  if (balance.trial === 'none' && balance.leftMs <= 0)
    return `Connect GitHub to get 10 free working hours · ${activeRuns} runs at once`;
  const trial =
    balance.trial === 'active' && balance.onlyTrial ? ' (free trial)' : '';
  return `${formatCompute(Math.max(0, balance.leftMs))} of working time left · ${activeRuns} runs at once${trial}`;
}

export const whoamiTool = defineTool({
  name: 'whoami',
  description:
    'Check that gx Cloud is connected and see which account this API key belongs to, its plan and the plan’s limits.',
  inputSchema: WhoamiInput,
  async handler(_args, { deps, user }): Promise<WhoamiOutput> {
    const { defaultAccessMode } = await getCredentials(deps.db, user.id);
    const plan = planOf(user.plan);
    const planLimits = limitsFor(plan);
    const limits = limitsView(planLimits);
    const label = planLabel(plan);
    // Internal accounts skip every balance check, so they have no balance to show.
    const balance =
      plan === 'internal'
        ? null
        : await balanceOf(deps.db, user.id, deps.clock.now());
    return {
      userId: toApiId('usr', user.id),
      email: user.email,
      emailVerified: user.emailVerifiedAt !== null,
      plan,
      planLabel: label,
      planSummary: hoursText(balance, planLimits.activeRuns) ?? `${label} · ${planLimits.activeRuns} runs at once`,
      limits,
      hours: balance && {
        leftMs: Math.max(0, balance.leftMs),
        grantedMs: balance.grantedMs,
        usedMs: balance.usedMs,
      },
      defaultProvider: effectiveProvider(deps.config, user),
      providers: {
        claude: { hasKey: defaultAccessMode.claude === 'api_key' },
        codex: { hasKey: defaultAccessMode.codex === 'api_key' },
      },
    };
  },
});
