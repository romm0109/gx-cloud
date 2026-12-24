import type {
  AnthropicCredentialDto,
  CredentialsResponse,
  SaveAnthropicKeyBody,
} from '@graph-execution-cloud/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, type ApiError } from './client';

export const CREDENTIALS_KEY = ['credentials'] as const;

/** The company whose key it is: `anthropic` for Claude, `openai` for Codex. */
export type KeyCompany = 'anthropic' | 'openai';
const PROVIDER_OF = { anthropic: 'claude', openai: 'codex' } as const;

/** The saved keys' hints and statuses, and each provider's default access mode. Never a key. */
export function useCredentials() {
  return useQuery<CredentialsResponse, ApiError>({
    queryKey: CREDENTIALS_KEY,
    queryFn: () => apiFetch<CredentialsResponse>('/api/v1/credentials'),
  });
}

function setKey(
  prev: CredentialsResponse | undefined,
  company: KeyCompany,
  dto: AnthropicCredentialDto | null,
): CredentialsResponse {
  const base: CredentialsResponse = prev ?? {
    anthropic: null,
    openai: null,
    defaultAccessMode: { claude: 'subscription', codex: 'subscription' },
  };
  return {
    ...base,
    [company]: dto,
    defaultAccessMode: {
      ...base.defaultAccessMode,
      [PROVIDER_OF[company]]: dto ? 'api_key' : 'subscription',
    },
  };
}

/** Adds or replaces a key. The server checks it with the company first. */
export function useSaveKey(company: KeyCompany) {
  const qc = useQueryClient();
  return useMutation<AnthropicCredentialDto, ApiError, SaveAnthropicKeyBody>({
    mutationFn: (b) =>
      apiFetch<AnthropicCredentialDto>(`/api/v1/credentials/${company}`, {
        method: 'PUT',
        json: b,
      }),
    onSuccess: (dto) => {
      qc.setQueryData<CredentialsResponse>(CREDENTIALS_KEY, (prev) =>
        setKey(prev, company, dto),
      );
      void qc.invalidateQueries({ queryKey: CREDENTIALS_KEY });
    },
  });
}

export function useDeleteKey(company: KeyCompany) {
  const qc = useQueryClient();
  return useMutation<void, ApiError, void>({
    mutationFn: () =>
      apiFetch<void>(`/api/v1/credentials/${company}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.setQueryData<CredentialsResponse>(CREDENTIALS_KEY, (prev) =>
        setKey(prev, company, null),
      );
      void qc.invalidateQueries({ queryKey: CREDENTIALS_KEY });
    },
  });
}

export const useSaveAnthropicKey = () => useSaveKey('anthropic');
export const useDeleteAnthropicKey = () => useDeleteKey('anthropic');
export const useSaveOpenAIKey = () => useSaveKey('openai');
export const useDeleteOpenAIKey = () => useDeleteKey('openai');
