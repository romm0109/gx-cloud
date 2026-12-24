import type { JobHandler } from '../worker/jobs.js';
import { renderEmail, type EmailTemplate } from './templates.js';

export interface SendEmailPayload {
  to: string;
  template: EmailTemplate;
  /** Holds tokenized links: never log it. */
  data: Record<string, string>;
}

export const sendEmailJob: JobHandler<SendEmailPayload> = async (
  { to, template, data },
  deps,
) => {
  const rendered = renderEmail(template, data);
  await deps.email.send({ to, ...rendered });
};
