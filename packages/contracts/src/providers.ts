import { z } from 'zod';

/** The coding agent a run works with: Claude Code or Codex. */
export const PROVIDERS = ['claude', 'codex'] as const;
export const Provider = z.enum(PROVIDERS);
export type Provider = z.infer<typeof Provider>;

export const PROVIDER_LABELS: Record<Provider, string> = {
  claude: 'Claude',
  codex: 'Codex',
};

/** Who bills a provider's work: the agent credential's provider. */
export const PROVIDER_BILLER = {
  claude: 'anthropic',
  codex: 'openai',
} as const satisfies Record<Provider, 'anthropic' | 'openai'>;
export type ProviderBiller = (typeof PROVIDER_BILLER)[Provider];
