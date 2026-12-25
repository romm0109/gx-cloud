import { AppError } from '../../lib/errors.js';
import type { AnthropicClient } from './types.js';

const unavailable = () =>
  new AppError(
    502,
    'anthropic_unavailable',
    'Anthropic didn’t answer. Try again in a minute.',
  );

export class HttpAnthropicClient implements AnthropicClient {
  private readonly base: string;

  private readonly ownModel: boolean;

  constructor(config: { ANTHROPIC_API_URL: string; AI_MODEL?: string }) {
    this.ownModel = Boolean(config.AI_MODEL);
    this.base = config.ANTHROPIC_API_URL.replace(/\/$/, '');
  }

  /** `GET /v1/models?limit=1`: uses no tokens. Never log the key or the request headers. */
  async checkKey(apiKey: string): Promise<'valid' | 'invalid'> {
    let res: Response;
    try {
      res = await fetch(`${this.base}/v1/models?limit=1`, {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          ...(this.ownModel ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw unavailable();
    }
    await res.body?.cancel().catch(() => {});
    // A server of the organization's own may have no model list: its first real call checks the key.
    if (res.status === 200 || (this.ownModel && res.status === 404))
      return 'valid';
    if (res.status === 401 || res.status === 403) return 'invalid';
    throw unavailable();
  }
}
