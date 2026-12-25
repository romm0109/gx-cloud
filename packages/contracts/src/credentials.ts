import { z } from 'zod';

/** An Anthropic API key, as the client and the server both check it. */
export const ANTHROPIC_KEY_RE = /^sk-ant-[A-Za-z0-9_-]{16,}$/;

/** `sk-ant-…` plus the last 4 characters: all of the key we ever show. */
export function anthropicKeyHint(apiKey: string): string {
  return `sk-ant-…${apiKey.slice(-4)}`;
}

/**
 * An OpenAI API key (`sk-proj-…`, `sk-svcacct-…`, older `sk-…`). The lookahead refuses
 * Anthropic keys, which also start with `sk-`.
 */
export const OPENAI_KEY_RE = /^sk-(?!ant-)[A-Za-z0-9_-]{20,}$/;

/** `sk-…` plus the last 4 characters: all of the key we ever show. */
export function openaiKeyHint(apiKey: string): string {
  return `sk-…${apiKey.slice(-4)}`;
}

/** The server checks the format: with an AI model of its own, a key can look like anything. */
export const SaveAnthropicKeyBody = z.object({
  apiKey: z.string().trim().min(1).max(512),
});
export type SaveAnthropicKeyBody = z.infer<typeof SaveAnthropicKeyBody>;

export const SaveOpenAIKeyBody = z.object({
  apiKey: z
    .string()
    .trim()
    .max(512)
    .refine((v) => OPENAI_KEY_RE.test(v)),
});
export type SaveOpenAIKeyBody = z.infer<typeof SaveOpenAIKeyBody>;

export const CredentialStatus = z.enum(['valid', 'invalid']);
export type CredentialStatus = z.infer<typeof CredentialStatus>;

export const AccessMode = z.enum(['api_key', 'subscription']);
export type AccessMode = z.infer<typeof AccessMode>;

export const AnthropicCredentialDto = z.object({
  hint: z.string(),
  status: CredentialStatus,
  addedAt: z.string(),
  updatedAt: z.string(),
});
export type AnthropicCredentialDto = z.infer<typeof AnthropicCredentialDto>;

export const OpenAICredentialDto = AnthropicCredentialDto;
export type OpenAICredentialDto = z.infer<typeof OpenAICredentialDto>;

export const CredentialsResponse = z.object({
  anthropic: AnthropicCredentialDto.nullable(),
  openai: OpenAICredentialDto.nullable(),
  /** For each provider: `api_key` when the user has a valid key from its company, else `subscription`. */
  defaultAccessMode: z.object({ claude: AccessMode, codex: AccessMode }),
});
export type CredentialsResponse = z.infer<typeof CredentialsResponse>;
