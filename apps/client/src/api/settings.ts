import type {
  SettingsDto,
  UpdateSettingsBody,
} from '@graph-execution-cloud/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, type ApiError } from './client';

export const SETTINGS_KEY = ['settings'] as const;

/** Provider, models, run defaults and timezone (`GET /api/v1/settings`). */
export function useSettings(opts: { enabled?: boolean } = {}) {
  return useQuery<SettingsDto, ApiError>({
    queryKey: SETTINGS_KEY,
    queryFn: () => apiFetch<SettingsDto>('/api/v1/settings'),
    enabled: opts.enabled ?? true,
  });
}

export function updateSettings(body: UpdateSettingsBody): Promise<SettingsDto> {
  return apiFetch<SettingsDto>('/api/v1/settings', {
    method: 'PATCH',
    json: body,
  });
}

/** `prev` with the patch applied: `models` merges per provider and per model. */
export function applySettingsPatch(
  prev: SettingsDto,
  body: UpdateSettingsBody,
): SettingsDto {
  const { models, ...rest } = body;
  const defined = Object.fromEntries(
    Object.entries(rest).filter(([, v]) => v !== undefined),
  ) as Partial<SettingsDto>;
  return {
    ...prev,
    ...defined,
    models: {
      claude: { ...prev.models.claude, ...stripUndefined(models?.claude) },
      codex: { ...prev.models.codex, ...stripUndefined(models?.codex) },
    },
  };
}

function stripUndefined<T extends object>(o: T | undefined): Partial<T> {
  return Object.fromEntries(
    Object.entries(o ?? {}).filter(([, v]) => v !== undefined),
  ) as Partial<T>;
}

/** Saves a change at once: shows it before the server answers, and rolls back on error. */
export function useUpdateSettings() {
  const qc = useQueryClient();
  return useMutation<
    SettingsDto,
    ApiError,
    UpdateSettingsBody,
    { prev?: SettingsDto }
  >({
    mutationFn: updateSettings,
    onMutate: async (body) => {
      await qc.cancelQueries({ queryKey: SETTINGS_KEY });
      const prev = qc.getQueryData<SettingsDto>(SETTINGS_KEY);
      if (prev)
        qc.setQueryData<SettingsDto>(
          SETTINGS_KEY,
          applySettingsPatch(prev, body),
        );
      return { prev };
    },
    onError: (_err, _body, ctx) => {
      if (ctx?.prev) qc.setQueryData(SETTINGS_KEY, ctx.prev);
    },
    onSuccess: (data) => qc.setQueryData(SETTINGS_KEY, data),
    onSettled: () => qc.invalidateQueries({ queryKey: SETTINGS_KEY }),
  });
}
