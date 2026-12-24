import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { EmailMessage, EmailSender } from './types.js';

interface InfoLogger {
  info(obj: object, msg?: string): void;
}

/** Dev: appends each email to a JSON-lines outbox file. */
export class ConsoleEmailSender implements EmailSender {
  constructor(
    private readonly file: string,
    private readonly logger?: InfoLogger,
  ) {}

  async send(message: EmailMessage): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const line = JSON.stringify({
      ...message,
      sentAt: new Date().toISOString(),
    });
    await appendFile(this.file, `${line}\n`, 'utf8');
    this.logger?.info(
      { to: message.to, subject: message.subject, outbox: this.file },
      `email: ${message.subject}`,
    );
  }
}

export class ResendEmailSender implements EmailSender {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}

  async send(message: EmailMessage): Promise<void> {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: this.from,
        to: [message.to],
        subject: message.subject,
        html: message.html,
        text: message.text,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      throw new Error(
        `Resend answered ${res.status}: ${(await res.text()).slice(0, 500)}`,
      );
    }
  }
}

/** Tests: keeps every email in `sent`. */
export class MemoryEmailSender implements EmailSender {
  readonly sent: EmailMessage[] = [];

  async send(message: EmailMessage): Promise<void> {
    this.sent.push({ ...message });
  }

  last(): EmailMessage | undefined {
    return this.sent[this.sent.length - 1];
  }

  clear(): void {
    this.sent.length = 0;
  }
}
