import type { OnboardingDto } from '@graph-execution-cloud/contracts';
import type { FastifyPluginAsync } from 'fastify';
import type { Deps } from '../../deps.js';
import { requireUser } from '../../lib/auth.js';
import { getOnboarding } from './onboarding.js';

export const onboardingRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.get('/onboarding', async (req, reply): Promise<OnboardingDto> => {
    const user = await requireUser(req, reply);
    return getOnboarding(deps.db, user.id, deps.clock.now());
  });
};
