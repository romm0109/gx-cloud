import type { FastifyInstance } from 'fastify';
import type { Deps } from '../deps.js';
import { onboardingRoutes } from './account/onboarding-routes.js';
import { accountRoutes } from './account/routes.js';
import { apiKeysRoutes } from './api-keys/routes.js';
import { connectedAppsRoutes } from './connected-apps/routes.js';
import { authRoutes } from './auth/routes.js';
import { credentialsRoutes } from './credentials/routes.js';
import { githubRoutes } from './github/routes.js';
import { healthRoutes } from './health/routes.js';
import { mediaRoutes } from './media/routes.js';
import { metricsRoutes } from './metrics/routes.js';
import { prdSkillRoutes } from './prd/routes.js';
import { pushRoutes } from './notifications/push-routes.js';
import { oauthRoutes } from './oauth/routes.js';
import { notificationsRoutes } from './notifications/routes.js';
import { slackRoutes } from './notifications/slack-routes.js';
import { questionsRoutes } from './questions/routes.js';
import { reposRoutes } from './repos/routes.js';
import { runsRoutes } from './runs/routes.js';
import { settingsRoutes } from './settings/routes.js';
import { usageRoutes } from './usage/routes.js';

/** Registers every area's routes. Later tasks append one `app.register(...)` line per area. */
export async function registerModules(
  app: FastifyInstance,
  deps: Deps,
): Promise<void> {
  await app.register(healthRoutes, { deps });
  await app.register(mediaRoutes, { deps });
  await app.register(prdSkillRoutes, { deps });
  await app.register(authRoutes, { prefix: '/api/v1/auth', deps });
  await app.register(accountRoutes, { prefix: '/api/v1', deps });
  await app.register(notificationsRoutes, { prefix: '/api/v1', deps });
  await app.register(apiKeysRoutes, { prefix: '/api/v1', deps });
  await app.register(connectedAppsRoutes, { prefix: '/api/v1', deps });
  await app.register(credentialsRoutes, { prefix: '/api/v1', deps });
  await app.register(pushRoutes, { prefix: '/api/v1/push', deps });
  await app.register(slackRoutes, { prefix: '/api/v1', deps });
  await app.register(settingsRoutes, { prefix: '/api/v1', deps });
  await app.register(githubRoutes, { prefix: '/api/v1', deps });
  await app.register(reposRoutes, { prefix: '/api/v1', deps });
  await app.register(onboardingRoutes, { prefix: '/api/v1', deps });
  await app.register(runsRoutes, { prefix: '/api/v1', deps });
  await app.register(metricsRoutes, { prefix: '/api/v1', deps });
  await app.register(questionsRoutes, { prefix: '/api/v1', deps });
  await app.register(usageRoutes, { prefix: '/api/v1', deps });
  await app.register(oauthRoutes, { deps });
}
