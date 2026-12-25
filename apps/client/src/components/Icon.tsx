import { gitHost } from '@graph-execution-cloud/contracts';
// Stroke icons used across the design (24×24 viewBox, currentColor).
const PATHS = {
  alert: 'M12 7v6M12 16.5v.5M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0',
  need: 'M12 6v8M12 18v.5',
  run: 'M12 3a9 9 0 1 0 9 9',
  check: 'M5 12l5 5 9-10',
  halfCircle: 'M12 3a9 9 0 1 0 0 18z',
  half: 'M12 3a9 9 0 1 0 0 18zM12 3a9 9 0 0 1 0 18',
  x: 'M7 7l10 10M17 7L7 17',
  xCircle: 'M9 9l6 6M15 9l-6 6M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0',
  dash: 'M6 12h12',
  lock: 'M6 11h12v9H6zM8 11V8a4 4 0 0 1 8 0v3',
  pause: 'M9 6v12M15 6v12',
  recover: 'M4 12a8 8 0 1 0 3-6.2M4 4v4h4',
  clock: 'M12 8v4l3 2M4 13a8 8 0 1 0 16 0a8 8 0 1 0 -16 0',
  wait: 'M12 7v5l3 2M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0',
  gauge: 'M4 18a8 8 0 1 1 16 0M12 18l4-6',
  stop: 'M5 5h14v14H5z',
  pr: 'M6 8.5v7M18 15.5V10a3 3 0 0 0-3-3h-4M3.5 6a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0M3.5 18a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0M15.5 18a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0',
  bell: 'M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10 20a2 2 0 0 0 4 0',
  arrowRight: 'M5 12h14M13 6l6 6-6 6',
  arrowLeft: 'M19 12H5M11 6l-6 6 6 6',
  external:
    'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  copy: 'M9 9h10v10H9zM5 15V5h10',
  scale: 'M12 3v18M5 7h14M7 7l-3 7a3 3 0 0 0 6 0zM17 7l-3 7a3 3 0 0 0 6 0z',
  key: 'M14.5 9.5a4.5 4.5 0 1 1-9 0a4.5 4.5 0 1 1 9 0M13 13l7 7M17 17l2-2',
  plug: 'M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4',
  // The git host's mark (`GIT_HOST`): GitLab's, or GitHub's.
  github:
    gitHost().kind === 'gitlab'
      ? 'M12 21L3 14L5.5 4.5L8.3 11h7.4l2.8-6.5L21 14z'
      : 'M9 19c-4 1.5-4-2-6-2.5M15 21v-3.5c0-1 .1-1.4-.5-2c2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2a4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12 12 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6c-.6.6-.6 1.2-.5 2V21',
  chevronDown: 'M6 9l6 6 6-6',
  chevronRight: 'M9 6l6 6-6 6',
  mail: 'M3 6h18v12H3zM3 7l9 6 9-6',
  sun: 'M12 4V2M12 22v-2M4 12H2M22 12h-2M5.6 5.6 4.2 4.2M19.8 19.8l-1.4-1.4M5.6 18.4l-1.4 1.4M19.8 4.2l-1.4 1.4M8 12a4 4 0 1 0 8 0a4 4 0 1 0 -8 0',
  moon: 'M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z',
  monitor: 'M3 4h18v12H3zM8 20h8M12 16v4',
  plus: 'M12 5v14M5 12h14',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  settings:
    'M12 15a3 3 0 1 0 0-6a3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3a1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5a1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8a1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1a1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5a1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  info: 'M12 11v6M12 7.5v.5M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0',
  eyeOff:
    'M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.1A9.8 9.8 0 0 1 12 5c6 0 9.5 7 9.5 7a17 17 0 0 1-3 3.7M6.6 6.6A17 17 0 0 0 2.5 12s3.5 7 9.5 7a9.6 9.6 0 0 0 5.4-1.6',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  play: 'M7 4l13 8-13 8z',
  exit: 'M10 4H5v16h5M15 8l4 4-4 4M19 12H9',
  continue: 'M5 5l7 7-7 7M13 5l7 7-7 7',
  retry: 'M20 12a8 8 0 1 1-3-6.2M20 4v4h-4',
  send: 'M21 3L10 14M21 3l-7 18-4-7-7-4z',
  checkAll: 'M2 12l5 5 9-10M12 16l1 1 9-10',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({
  name,
  size = 16,
  strokeWidth = 2,
  className,
  style,
}: {
  name: IconName;
  size?: number;
  strokeWidth?: number;
  className?: string;
  style?: React.CSSProperties;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      style={{ flex: 'none', ...style }}
    >
      <path d={PATHS[name]} />
    </svg>
  );
}

/** The gx mark, same shapes as public/favicon.svg; colours follow the in-app theme (--logo-bg / --logo-fg). */
export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg
      className="gx-logo"
      width={size}
      height={size}
      viewBox="0 0 22 22"
      fill="none"
      aria-hidden="true"
      data-testid="gx-logo"
    >
      <rect x="1" y="1" width="20" height="20" rx="5" fill="var(--logo-bg)" />
      <circle cx="7" cy="7.5" r="2" fill="var(--logo-fg)" />
      <circle cx="15" cy="7.5" r="2" fill="var(--logo-fg)" />
      <circle cx="11" cy="15" r="2" fill="var(--logo-fg)" />
      <path
        d="M7 9.5 10 13.3M15 9.5 12 13.3"
        stroke="var(--logo-fg)"
        strokeWidth="1.4"
      />
    </svg>
  );
}
