import { z } from 'zod';
import { PROVIDER_LABELS, Provider } from './providers.js';

export interface ModelOption {
  id: string;
  label: string;
}

/** The models each provider's runs can use. */
export const PROVIDER_MODELS: Record<Provider, ModelOption[]> = {
  claude: [
    { id: 'claude-fable-5-2', label: 'Fable 5.2' },
    { id: 'claude-opus-5-5', label: 'Opus 5.5' },
    { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
  ],
  codex: [
    { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
  ],
};

/**
 * A provider's two models: `strong` for our agents (PRD checker, setup, planner, arbiter, demo,
 * joint tester), `light` for the engine's task agents.
 */
export const ModelPair = z.object({ strong: z.string(), light: z.string() });
export type ModelPair = z.infer<typeof ModelPair>;

export const DEFAULT_MODELS: Record<Provider, ModelPair> = {
  claude: { strong: 'claude-opus-5-5', light: 'claude-sonnet-5-5' },
  codex: { strong: 'gpt-6.2-sol', light: 'gpt-6-luna' },
};

/** Whether `id` is one of `provider`'s models. */
export function isProviderModel(provider: Provider, id: string): boolean {
  return PROVIDER_MODELS[provider].some((m) => m.id === id);
}

/** The model's label, like `Opus 5.5`; the id itself when it isn't listed. */
export function modelLabel(provider: Provider, id: string): string {
  return PROVIDER_MODELS[provider].find((m) => m.id === id)?.label ?? id;
}

/** The error message for a model id that isn't one of `provider`'s. */
export function invalidModelMessage(provider: Provider, id: string): string {
  return `${id} isn't a ${PROVIDER_LABELS[provider]} model.`;
}

/** How much the arbiter decides alone (PRD §7.8). */
export const AUTONOMY_LEVELS = ['ask', 'decide'] as const;
export const AutonomySchema = z.enum(AUTONOMY_LEVELS);
export type Autonomy = z.infer<typeof AutonomySchema>;

/** How big the planner makes the PRs while slicing is on. */
export const PR_SIZES = ['bigger', 'smaller'] as const;
export const PrSizeSchema = z.enum(PR_SIZES);
export type PrSize = z.infer<typeof PrSizeSchema>;

export const SettingsDto = z.object({
  /** The provider new runs use unless the coding agent asks for another one. */
  defaultProvider: Provider,
  models: z.object({ claude: ModelPair, codex: ModelPair }),
  defaultAutonomy: AutonomySchema,
  defaultTaskApproval: z.boolean(),
  /** Split each feature into stacked slice PRs (stacked-slices PRD §7.1). On by default. */
  slicePrs: z.boolean(),
  /** How big the planner makes the PRs while `slicePrs` is on. */
  prSize: PrSizeSchema,
  timezone: z.string().nullable(),
  /** Server feature flags the dashboard follows. */
  features: z.object({ slack: z.boolean(), codex: z.boolean() }),
});
export type SettingsDto = z.infer<typeof SettingsDto>;

export const UpdateSettingsBody = z
  .object({
    defaultProvider: Provider.optional(),
    models: z
      .object({
        claude: ModelPair.partial().optional(),
        codex: ModelPair.partial().optional(),
      })
      .optional(),
    defaultAutonomy: AutonomySchema.optional(),
    defaultTaskApproval: z.boolean().optional(),
    slicePrs: z.boolean().optional(),
    prSize: PrSizeSchema.optional(),
    timezone: z.string().min(1).max(64).optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'Send at least one setting.',
  });
export type UpdateSettingsBody = z.infer<typeof UpdateSettingsBody>;
