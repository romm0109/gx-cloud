/** Email templates. Later tasks add more names to `EmailTemplate` and cases to the switch. */
export type EmailTemplate =
  | 'verify_email'
  | 'reset_password'
  | 'signup_review'
  | 'access_approved';

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function layout({
  heading,
  body,
  button,
  footer,
}: {
  heading: string;
  body: string;
  button: { label: string; href: string };
  footer: string;
}): string {
  const href = escapeHtml(button.href);
  return `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1a1d21;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid #e3e6ea;border-radius:12px;padding:32px;">
<tr><td style="font-weight:700;font-size:15px;padding-bottom:20px;">gx Cloud</td></tr>
<tr><td style="font-size:20px;font-weight:600;padding-bottom:12px;">${escapeHtml(heading)}</td></tr>
<tr><td style="font-size:15px;line-height:1.5;color:#3d434b;padding-bottom:24px;">${escapeHtml(body)}</td></tr>
<tr><td style="padding-bottom:24px;"><a href="${href}" style="display:inline-block;background:#3b5bdb;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 20px;border-radius:8px;">${escapeHtml(button.label)}</a></td></tr>
<tr><td style="font-size:13px;line-height:1.5;color:#6b727b;">${escapeHtml(footer)}<br><br>Or paste this link into your browser:<br><a href="${href}" style="color:#3b5bdb;word-break:break-all;">${href}</a></td></tr>
</table></td></tr></table>
</body></html>`;
}

export function renderEmail(
  template: EmailTemplate,
  data: Record<string, string>,
): RenderedEmail {
  switch (template) {
    case 'verify_email': {
      const link = data.link ?? '';
      return {
        subject: 'Verify your email for gx Cloud',
        text: `Open this link to verify your email: ${link}. It expires in 24 hours. If you didn't create a gx Cloud account, ignore this email.`,
        html: layout({
          heading: 'Verify your email',
          body: 'Open this link to verify your email. It expires in 24 hours.',
          button: { label: 'Verify email', href: link },
          footer: "If you didn't create a gx Cloud account, ignore this email.",
        }),
      };
    }
    case 'reset_password': {
      const link = data.link ?? '';
      return {
        subject: 'Reset your gx Cloud password',
        text: `Open this link to set a new password: ${link}. It works once and expires in 1 hour. If you didn't ask for this, ignore this email; your password hasn't changed.`,
        html: layout({
          heading: 'Reset your password',
          body: 'Open this link to set a new password. It works once and expires in 1 hour.',
          button: { label: 'Set a new password', href: link },
          footer:
            "If you didn't ask for this, ignore this email; your password hasn't changed.",
        }),
      };
    }
    case 'signup_review': {
      const link = data.link ?? '';
      const email = data.email ?? '';
      return {
        subject: `New gx Cloud sign-up: ${email}`,
        text: `${email} verified their email and is waiting for access to gx Cloud. Open this link to approve or reject the request: ${link}. The link works for 30 days.`,
        html: layout({
          heading: 'New sign-up waiting for you',
          body: `${email} verified their email and is waiting for access to gx Cloud.`,
          button: { label: 'Review request', href: link },
          footer:
            'You get this email because sign-ups need your approval. The link works for 30 days.',
        }),
      };
    }
    case 'access_approved': {
      const link = data.link ?? '';
      return {
        subject: 'Your gx Cloud account is ready',
        text: `Your gx Cloud account was approved. Log in to get started: ${link}.`,
        html: layout({
          heading: "You're in",
          body: 'Your gx Cloud account was approved. Log in to get started.',
          button: { label: 'Open gx Cloud', href: link },
          footer: 'You get this email because you signed up for gx Cloud.',
        }),
      };
    }
    default: {
      const never: never = template;
      throw new Error(`Unknown email template: ${String(never)}`);
    }
  }
}
