import type { SlackSender } from './types.js';

/** Posts `{ text }` to an incoming webhook. Errors never contain the webhook URL (it's a secret). */
export class FetchSlackSender implements SlackSender {
  async send(webhookUrl: string, text: string): Promise<void> {
    let res: Response;
    try {
      res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      // fetch errors can carry the URL in their cause; keep only the kind of failure.
      const name = err instanceof Error ? err.name : 'Error';
      throw new Error(
        name === 'TimeoutError' ? 'slack_timeout' : 'slack_network_error',
      );
    }
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`slack_http_${res.status}: ${body}`);
    }
  }
}

export class MemorySlackSender implements SlackSender {
  readonly sent: { webhookUrl: string; text: string }[] = [];
  /** Set to make the next sends throw this error. */
  failWith: Error | null = null;

  async send(webhookUrl: string, text: string): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.sent.push({ webhookUrl, text });
  }

  clear(): void {
    this.sent.length = 0;
    this.failWith = null;
  }
}
