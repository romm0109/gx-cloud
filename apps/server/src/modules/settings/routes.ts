import {
  UpdateSettingsBody,
  type SettingsDto,
} from '@graph-execution-cloud/contracts';
import type { FastifyPluginAsync } from 'fastify';
import type { Deps } from '../../deps.js';
import { requireUser } from '../../lib/auth.js';
import { parse } from '../../lib/validate.js';
import { getSettings, updateSettings } from './service.js';

const features = (deps: Deps): SettingsDto['features'] => ({
  slack: deps.config.SLACK_ENABLED,
  codex: deps.config.FEATURE_CODEX,
});

/**
 * `GET` and `PATCH /settings` only: `/settings/notifications` and `/settings/slack`
 * belong to the notifications area.
 */
export const settingsRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.get('/settings', async (req, reply): Promise<SettingsDto> => {
    const user = await requireUser(req, reply);
    return {
      ...(await getSettings(deps.db, user.id)),
      features: features(deps),
    };
  });

  app.patch('/settings', async (req, reply): Promise<SettingsDto> => {
    const user = await requireUser(req, reply);
    const body = parse(UpdateSettingsBody, req.body);
    const settings = await updateSettings(
      deps.db,
      user.id,
      body,
      deps.clock.now(),
      { codex: deps.config.FEATURE_CODEX },
    );
    return { ...settings, features: features(deps) };
  });
};
