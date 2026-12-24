import { escapeHtml, type RenderedEmail } from '../../emails/templates.js';
import type { NotificationKind } from './service.js';

/**
 * A `github_needed` about a repo we lost access to (R4.5, `repoAccessLostText`), not about the
 * connection: reconnecting GitHub doesn't help, so it isn't titled "Reconnect GitHub".
 */
export const isRepoAccessLostNotice = (text: string): boolean =>
  text.startsWith('We lost access to ');

const SUBJECTS: Record<NotificationKind, (text: string) => string> = {
  input_needed: (t) => `Input needed: ${t}`,
  reminder: (t) => `Reminder: ${t}`,
  sign_in_needed: () => 'Sign in to continue your run',
  compute_80: () => "80% of today's hours used",
  pr_ready: () => 'PR ready',
  demo_skipped: () => 'No demo for a slice',
  github_needed: (t) =>
    isRepoAccessLostNotice(t)
      ? 'Restore access to your repo to get your pull requests'
      : 'Reconnect GitHub to get your pull requests',
  run_partial: () => 'Run partly done',
  run_failed: () => 'Run failed',
  daily_limit: () => 'Out of hours for today',
  low_balance: () => 'Less than 1 hour left',
  no_balance: () => 'Out of working hours',
  hours_added: () => 'Hours added',
};

/** The email for one notification: its text and link only, nothing else. */
export function renderNotificationEmail({
  kind,
  text,
  absoluteUrl,
  appUrl,
}: {
  kind: NotificationKind;
  text: string;
  absoluteUrl: string;
  /** Defaults to the origin of `absoluteUrl`. */
  appUrl?: string;
}): RenderedEmail {
  const base = appUrl ?? new URL(absoluteUrl).origin;
  const settingsUrl = `${base}/settings#notifications`;
  const footer = `You get this email because of your notification settings: ${settingsUrl}`;
  const subject = SUBJECTS[kind](text).replace(/[\r\n]+/g, ' ');
  const href = escapeHtml(absoluteUrl);
  const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1a1d21;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid #e3e6ea;border-radius:12px;padding:32px;">
<tr><td style="font-weight:700;font-size:15px;padding-bottom:20px;">gx Cloud</td></tr>
<tr><td style="font-size:15px;line-height:1.5;color:#3d434b;padding-bottom:24px;">${escapeHtml(text)}</td></tr>
<tr><td style="padding-bottom:24px;"><a href="${href}" style="display:inline-block;background:#3b5bdb;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 20px;border-radius:8px;">Open in gx Cloud</a></td></tr>
<tr><td style="font-size:13px;line-height:1.5;color:#6b727b;">You get this email because of your notification settings: <a href="${escapeHtml(settingsUrl)}" style="color:#3b5bdb;">${escapeHtml(settingsUrl)}</a></td></tr>
</table></td></tr></table>
</body></html>`;
  return {
    subject,
    html,
    text: `${text}\n\nOpen in gx Cloud: ${absoluteUrl}\n\n${footer}`,
  };
}
