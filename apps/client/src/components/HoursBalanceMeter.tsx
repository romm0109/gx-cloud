// The account's working hours left, shared by all its runs (`GET /api/v1/usage/balance`).
import type { HoursBalanceView } from '@graph-execution-cloud/contracts';
import { useEffect, useState } from 'react';
import { githubConnectUrl } from '../api/github';
import { formatMinutes } from '../data/status';
import { moreHoursMailto } from '../lib/contact';

const HOUR_MS = 60 * 60_000;

/** Below this much time left the meter turns to the warning tone. */
export const LOW_HOURS_MS = HOUR_MS;

/** The bar is full at this much time left, or at the balance if that is more. */
const BAR_FULL_MS = 10 * HOUR_MS;

/**
 * The hours left from the server's numbers, ticking every second while runs count:
 * each counting run spends the elapsed time since the data arrived.
 */
export function useHoursLeftNow(hours: HoursBalanceView): number {
  const { leftMs } = hours;
  const counting = hours.activeRuns.filter((r) => r.counting).length;
  const [since, setSince] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const start = Date.now();
    setSince(start);
    setNow(start);
    if (!counting) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hours, leftMs, counting]);

  return Math.max(0, leftMs - counting * Math.max(0, now - since));
}

export function HoursBalanceMeter({
  hours,
  compact,
}: {
  hours: HoursBalanceView;
  compact?: boolean;
}) {
  const leftMs = useHoursLeftNow(hours);
  // Round up, so the meter reads "No hours left" only once the time is really gone.
  const leftMin = Math.ceil(leftMs / 60_000);
  const none = leftMs <= 0;
  const connect = none && hours.trial === 'none';
  const low = leftMs < LOW_HOURS_MS;
  const text = connect
    ? 'Connect GitHub to get 10 free hours'
    : none
      ? 'No hours left'
      : hours.onTrial
        ? `${formatMinutes(leftMin)} left of your free trial`
        : `${formatMinutes(leftMin)} left`;
  const pct = Math.max(
    0,
    Math.min(100, (leftMs / Math.max(leftMs, BAR_FULL_MS)) * 100),
  );
  const bar = low ? 'var(--warn)' : 'var(--fg)';
  const txt = low ? 'var(--warn)' : 'var(--fg)';
  const shared = 'Shared by all your runs';

  const meter = (
    <div
      role="meter"
      aria-label="Working hours left"
      aria-valuemin={0}
      aria-valuemax={Math.max(leftMin, BAR_FULL_MS / 60_000)}
      aria-valuenow={leftMin}
      aria-valuetext={text}
      style={{
        position: 'relative',
        height: compact ? 4 : 6,
        width: compact ? 80 : '100%',
        flex: compact ? '0 0 80px' : undefined,
        borderRadius: 4,
        background: 'var(--border2)',
        overflow: 'hidden',
      }}
    >
      <div
        data-testid="hours-balance-fill"
        className="hours-fill"
        style={{
          position: 'absolute',
          top: 0,
          bottom: 0,
          left: 0,
          width: `${pct}%`,
          background: bar,
          transition: 'width 400ms ease',
        }}
      />
    </div>
  );

  const action = connect ? (
    <a className="btn btn-sm" href={githubConnectUrl('settings')}>
      Connect GitHub
    </a>
  ) : low && compact ? (
    <a href={moreHoursMailto()} style={{ fontSize: 12 }}>
      Need more hours?
    </a>
  ) : null;

  if (compact) {
    return (
      <div
        className="daily-hours daily-hours-compact"
        data-tone={low ? 'warn' : 'ok'}
        title={shared}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          fontSize: 12.5,
          whiteSpace: 'nowrap',
          flexWrap: 'wrap',
        }}
      >
        {meter}
        <strong style={{ fontWeight: 500, color: txt }}>{text}</strong>
        {action}
      </div>
    );
  }

  return (
    <div
      className="daily-hours"
      data-tone={low ? 'warn' : 'ok'}
      title={shared}
      style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 8,
        }}
      >
        <strong className="daily-hours-left" style={{ color: txt }}>
          {text}
        </strong>
        {connect && action}
      </div>
      {meter}
      <div className="fg3" style={{ fontSize: 13 }}>
        {shared}
      </div>
    </div>
  );
}
