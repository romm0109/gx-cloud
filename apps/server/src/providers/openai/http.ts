import { AppError } from '../../lib/errors.js';
import type { OpenAIClient } from './types.js';

export const openaiKeyRejected = () =>
  new AppError(400, 'invalid_key', 'OpenAI didn’t accept this key.');

export const openaiUnreachable = () =>
  new AppError(
    502,
    'provider_unreachable',
    'We couldn’t reach OpenAI to check the key. Try again in a minute.',
  );

export class HttpOpenAIClient implements OpenAIClient {
  private readonly base: string;

  constructor(config: { OPENAI_API_URL: string }) {
    this.base = config.OPENAI_API_URL.replace(/\/$/, '');
  }

  /** `GET /models`: uses no tokens. Never log the key or the request headers. */
  async checkKey(apiKey: string): Promise<'valid'> {
    let res: Response;
    try {
      res = await fetch(`${this.base}/models`, {
        headers: { authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw openaiUnreachable();
    }
    await res.body?.cancel().catch(() => {});
    if (res.status === 200) return 'valid';
    if (res.status === 401) throw openaiKeyRejected();
    throw openaiUnreachable();
  }
}
