import {
  isProviderModel,
  modelLabel,
  PROVIDER_MODELS,
  type ModelPair,
  type Provider,
} from '@graph-execution-cloud/contracts';
import type { users } from '@graph-execution-cloud/db';
import type { Config } from '../../config.js';
import { AppError } from '../../lib/errors.js';

/** Codex is off (`FEATURE_CODEX`). */
export const providerUnavailable = () =>
  new AppError(400, 'provider_unavailable', "Codex isn't available yet.");

type UserProviderColumns = Pick<
  typeof users.$inferSelect,
  | 'defaultProvider'
  | 'claudeStrongModel'
  | 'claudeLightModel'
  | 'codexStrongModel'
  | 'codexLightModel'
>;

/**
 * The provider a new run uses: the one the coding agent asked for, else the user's default.
 * While Codex is off, a saved `codex` default gives `claude` (the saved value is kept).
 */
export function effectiveProvider(
  config: Pick<Config, 'FEATURE_CODEX'>,
  user: Pick<UserProviderColumns, 'defaultProvider'>,
  requested?: Provider,
): Provider {
  if (requested) return requested;
  if (user.defaultProvider === 'codex' && !config.FEATURE_CODEX)
    return 'claude';
  return user.defaultProvider;
}

/** The user's current strong and light models for `provider`. */
export function userModels(
  user: UserProviderColumns,
  provider: Provider,
): ModelPair {
  return provider === 'codex'
    ? { strong: user.codexStrongModel, light: user.codexLightModel }
    : { strong: user.claudeStrongModel, light: user.claudeLightModel };
}

/**
 * The run's models: the user's pair, with `requested` (start_run's `models`) in place of either
 * one. A requested model that isn't one of the provider's listed models is refused.
 */
export function runModels(
  user: ModelPair,
  provider: Provider,
  requested?: { strong?: string; light?: string },
): ModelPair {
  for (const role of ['strong', 'light'] as const) {
    const id = requested?.[role];
    if (id && !isProviderModel(provider, id))
      throw new AppError(
        400,
        'model_unavailable',
        `${id} isn't a ${provider === 'codex' ? 'Codex' : 'Claude'} model gx can use. Choose one of: ${PROVIDER_MODELS[provider]
          .map((m) => `${m.id} (${modelLabel(provider, m.id)})`)
          .join(', ')}.`,
        { role, model: id },
      );
  }
  return {
    strong: requested?.strong ?? user.strong,
    light: requested?.light ?? user.light,
  };
}
