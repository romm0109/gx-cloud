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

  constructor(config: { ANTHROPIC_API_URL: string }) {
    this.base = config.ANTHROPIC_API_URL.replace(/\/$/, '');
  }

  /** `GET /v1/models?limit=1`: uses no tokens. Never log the key or the request headers. */
  async checkKey(apiKey: string): Promise<'valid' | 'invalid'> {
    let res: Response;
    try {
      res = await fetch(`${this.base}/v1/models?limit=1`, {
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw unavailable();
    }
    await res.body?.cancel().catch(() => {});
    if (res.status === 200) return 'valid';
    if (res.status === 401 || res.status === 403) return 'invalid';
    throw unavailable();
  }
}
