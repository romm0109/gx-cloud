// Runs don't start until the email is verified (cloud-product PRD 6.2), so the app says it up front.
import { useState } from 'react';
import { useMe, useResendVerification } from '../api/auth';
import { mmss, useCooldown } from '../lib/cooldown';
import { Icon } from './Icon';

/** "Verify your email before starting a run", with **Resend email**. Nothing once it is verified. */
export function VerifyEmailBanner({ className }: { className?: string }) {
  const me = useMe().data;
  const resend = useResendVerification();
  const [left, start] = useCooldown();
  const [sent, setSent] = useState(false);
  if (!me || me.emailVerified) return null;

  return (
    <section
      aria-label="Email verification"
      className={['banner-need', className].filter(Boolean).join(' ')}
      style={{ minWidth: 0 }}
    >
      <Icon
        name="mail"
        size={20}
        strokeWidth={2.2}
        style={{ color: 'var(--need)', flexShrink: 0 }}
      />
      <div style={{ flex: '1 1 240px', minWidth: 0 }}>
        <p style={{ margin: 0, overflowWrap: 'anywhere' }}>
          <strong>Verify your email before starting a run.</strong>{' '}
          <span className="fg2">We sent a link to {me.email}.</span>
        </p>
        <p aria-live="polite" style={{ fontSize: 13, color: 'var(--ok)' }}>
          {sent &&
            (left > 0
              ? `Sent again. You can resend in ${mmss(left)}.`
              : 'Sent again.')}
        </p>
        {resend.error && (
          <p role="alert" className="field-error">
            {resend.error.message}
          </p>
        )}
      </div>
      <button
        type="button"
        className="btn btn-need"
        disabled={left > 0 || resend.isPending}
        onClick={() =>
          resend.mutate(
            { email: me.email },
            {
              onSuccess: () => {
                setSent(true);
                start();
              },
            },
          )
        }
      >
        Resend email
      </button>
    </section>
  );
}
