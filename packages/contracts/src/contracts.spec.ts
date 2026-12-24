import {
  ApiErrorBody,
  DEFAULT_MODELS,
  HealthResponse,
  invalidModelMessage,
  isProviderModel,
  modelLabel,
  PROVIDER_BILLER,
  PROVIDER_LABELS,
  PROVIDER_MODELS,
  Provider,
  RunnerConfig,
  StartRunInput,
  UpdateSettingsBody,
} from './index.js';

describe('contracts', () => {
  it('parses an error body', () => {
    expect(ApiErrorBody.parse({ error: { code: 'x', message: 'y' } })).toEqual({
      error: { code: 'x', message: 'y' },
    });
    expect(ApiErrorBody.safeParse({ error: { code: 'x' } }).success).toBe(
      false,
    );
  });

  it('parses a health response', () => {
    expect(HealthResponse.parse({ ok: true, role: 'all' }).role).toBe('all');
  });
});

describe('providers and models', () => {
  it('has Claude and Codex, billed by Anthropic and OpenAI', () => {
    expect(Provider.options).toEqual(['claude', 'codex']);
    expect(PROVIDER_LABELS).toEqual({ claude: 'Claude', codex: 'Codex' });
    expect(PROVIDER_BILLER).toEqual({ claude: 'anthropic', codex: 'openai' });
  });

  it('lists each provider’s models, with defaults among them', () => {
    expect(PROVIDER_MODELS.claude.map((m) => m.id)).toEqual([
      'claude-fable-5-2',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
    ]);
    expect(PROVIDER_MODELS.codex.map((m) => m.id)).toEqual([
      'gpt-6.2-astra',
      'gpt-6.2-sol',
      'gpt-6-luna',
    ]);
    expect(DEFAULT_MODELS).toEqual({
      claude: { strong: 'claude-opus-5-5', light: 'claude-sonnet-5-5' },
      codex: { strong: 'gpt-6.2-sol', light: 'gpt-6-luna' },
    });
    for (const p of Provider.options) {
      expect(isProviderModel(p, DEFAULT_MODELS[p].strong)).toBe(true);
      expect(isProviderModel(p, DEFAULT_MODELS[p].light)).toBe(true);
    }
  });

  it('checks that a model belongs to its provider', () => {
    expect(isProviderModel('claude', 'claude-haiku-5-5')).toBe(true);
    expect(isProviderModel('codex', 'claude-opus-5-5')).toBe(false);
    expect(isProviderModel('claude', 'gpt-6-luna')).toBe(false);
    expect(isProviderModel('claude', 'gpt-9')).toBe(false);
    expect(invalidModelMessage('codex', 'claude-opus-5-5')).toBe(
      "claude-opus-5-5 isn't a Codex model.",
    );
    expect(invalidModelMessage('claude', 'gpt-9')).toBe(
      "gpt-9 isn't a Claude model.",
    );
  });

  it('labels a model, falling back to its id', () => {
    expect(modelLabel('claude', 'claude-opus-5-5')).toBe('Opus 5.5');
    expect(modelLabel('codex', 'gpt-6.2-astra')).toBe('GPT-6.2 Astra');
    expect(modelLabel('codex', 'gpt-9')).toBe('gpt-9');
  });

  it('accepts partial model patches and a default provider in a settings patch', () => {
    expect(
      UpdateSettingsBody.safeParse({ models: { codex: { light: 'gpt-6.2-sol' } } })
        .success,
    ).toBe(true);
    expect(UpdateSettingsBody.safeParse({ defaultProvider: 'codex' }).success).toBe(true);
    expect(UpdateSettingsBody.safeParse({ defaultProvider: 'gemini' }).success).toBe(false);
    expect(UpdateSettingsBody.safeParse({ arbiterModel: 'claude-opus-5-5' }).success).toBe(
      false,
    );
  });

  it('takes an optional provider in start_run and requires the models in the runner config', () => {
    const base = { prd: '# P', repos: [{ fullName: 'acme/api' }] };
    expect(StartRunInput.parse({ ...base, provider: 'codex' }).provider).toBe('codex');
    expect(StartRunInput.parse(base).provider).toBeUndefined();
    expect(StartRunInput.safeParse({ ...base, provider: 'anthropic' }).success).toBe(false);
    const shape = RunnerConfig.shape;
    expect(Object.keys(shape)).toEqual(
      expect.arrayContaining(['provider', 'strongModel', 'lightModel']),
    );
    expect(Object.keys(shape)).not.toContain('arbiterModel');
    expect(Object.keys(shape.gateway.shape)).toContain('openaiBaseUrl');
  });
});
