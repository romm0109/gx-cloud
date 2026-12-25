import { z } from 'zod';
import { SetupSpec } from './setup.js';

/* ---------------- Allowed hosts ---------------- */

export const MAX_ALLOWED_HOSTS = 10;

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOSTNAME_RE = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})+$`);
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
/** Hosts that are always refused, besides IP literals and the suffixes below. */
const REFUSED_HOSTS = [
  'localhost',
  'metadata.google.internal',
  '169.254.169.254',
];
const REFUSED_SUFFIXES = ['.internal', '.local', '.localhost'];

const MSG_EXACT = 'Use an exact hostname, like npm.acme.dev.';
const MSG_BARE = 'Enter just the hostname, without https:// or a path.';
const MSG_INTERNAL = "Internal and local addresses can't be allowed.";

/** `host` and `port` of an entry; the port is 443 when there's none. */
function splitHostPort(entry: string): { host: string; port: number } {
  const i = entry.lastIndexOf(':');
  if (i < 0) return { host: entry, port: 443 };
  return { host: entry.slice(0, i), port: Number(entry.slice(i + 1)) };
}

/** Lowercased, trimmed form used for storage and comparison. */
export function normalizeAllowedHost(raw: string): string {
  return raw.trim().toLowerCase();
}

const sameHost = (a: string, b: string) => {
  const x = splitHostPort(normalizeAllowedHost(a));
  const y = splitHostPort(normalizeAllowedHost(b));
  return x.host === y.host && x.port === y.port;
};

/**
 * Returns an error message or null. Normalises to lowercase. Exact host, optional :port (1–65535).
 * The server passes `ownHosts` (our own hostnames; their subdomains are refused too); the
 * dashboard calls it without, so the server's check is the one that counts.
 */
export function validateAllowedHost(
  raw: string,
  existing: string[],
  ownHosts: string[] = [],
): string | null {
  const h = normalizeAllowedHost(raw);
  if (!h) return MSG_EXACT;
  if (h.includes('*')) return MSG_EXACT;
  if (
    /^[a-z][a-z0-9+.-]*:\/\//.test(h) ||
    h.includes('/') ||
    h.includes('?') ||
    h.includes('#') ||
    h.includes('@')
  )
    return MSG_BARE;
  // IPv6 literals, bracketed or not.
  if (h.startsWith('[') || (h.match(/:/g)?.length ?? 0) > 1)
    return MSG_INTERNAL;

  const colon = h.indexOf(':');
  const host = colon < 0 ? h : h.slice(0, colon);
  if (colon >= 0) {
    const portText = h.slice(colon + 1);
    if (!/^\d{1,5}$/.test(portText)) return MSG_EXACT;
    const port = Number(portText);
    if (port < 1 || port > 65535) return MSG_EXACT;
  }

  const bare = host.replace(/\.$/, '');
  if (IPV4_RE.test(bare) || /^\d+$/.test(bare)) return MSG_INTERNAL;
  if (REFUSED_HOSTS.includes(bare)) return MSG_INTERNAL;
  if (REFUSED_SUFFIXES.some((s) => bare.endsWith(s))) return MSG_INTERNAL;
  for (const own of ownHosts) {
    const o = own.toLowerCase();
    if (o && (bare === o || bare.endsWith(`.${o}`))) return MSG_INTERNAL;
  }
  if (!HOSTNAME_RE.test(host)) return MSG_EXACT;

  if (existing.some((e) => sameHost(e, h)))
    return `${h} is already on the list.`;
  if (existing.length >= MAX_ALLOWED_HOSTS)
    return `You can add at most ${MAX_ALLOWED_HOSTS} hosts.`;
  return null;
}

/* ---------------- Secrets ---------------- */

export const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
export const REFUSED_SECRET_NAMES = [
  'PATH',
  'HOME',
  'ANTHROPIC_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
];
export const MAX_SECRET_NAME_LENGTH = 128;
/** 64 KB, counted in UTF-8 bytes. */
export const MAX_SECRET_VALUE_BYTES = 64 * 1024;

/** Returns an error message or null. Also refuses names starting with `GX_`. */
export function validateSecretName(name: string): string | null {
  if (!SECRET_NAME_RE.test(name) || name.length > MAX_SECRET_NAME_LENGTH)
    return 'Use capital letters, numbers and underscores, like SENTRY_DSN.';
  if (REFUSED_SECRET_NAMES.includes(name) || name.startsWith('GX_'))
    return `${name} is reserved. Pick another name.`;
  return null;
}

/* ---------------- Saved setup ---------------- */

// `SetupSpec` lives in `setup.ts` (the `.gx/setup.json` format).

/* ---------------- DTOs ---------------- */

export const GitHubRepoChoiceDto = z.object({
  githubRepoId: z.number(),
  fullName: z.string(),
  isPrivate: z.boolean(),
  canPush: z.boolean(),
  selected: z.boolean(),
});
export type GitHubRepoChoiceDto = z.infer<typeof GitHubRepoChoiceDto>;

export const ListGitHubReposResponse = z.object({
  items: z.array(GitHubRepoChoiceDto),
});
export type ListGitHubReposResponse = z.infer<typeof ListGitHubReposResponse>;

export const RepoStatus = z.enum(['active', 'no_access', 'not_found']);
export type RepoStatus = z.infer<typeof RepoStatus>;

export const RepoDto = z.object({
  /** `repo_…` */
  id: z.string(),
  githubRepoId: z.number(),
  fullName: z.string(),
  isPrivate: z.boolean(),
  defaultBaseBranch: z.string().nullable(),
  allowedHosts: z.array(z.string()),
  secrets: z.array(z.object({ name: z.string(), updatedAt: z.string() })),
  setup: z.object({ spec: SetupSpec, lastSucceededAt: z.string() }).nullable(),
  status: RepoStatus,
});
export type RepoDto = z.infer<typeof RepoDto>;

export const ListReposResponse = z.object({ items: z.array(RepoDto) });
export type ListReposResponse = z.infer<typeof ListReposResponse>;

export const SelectRepoBody = z.object({
  fullName: z
    .string()
    .trim()
    .min(3)
    .max(200)
    .regex(/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/),
});
export type SelectRepoBody = z.infer<typeof SelectRepoBody>;

export const UpdateRepoBody = z.object({
  defaultBaseBranch: z.string().trim().max(255).nullable().optional(),
  // The count limit is checked host by host so the error names the host.
  allowedHosts: z.array(z.string().max(300)).max(50).optional(),
});
export type UpdateRepoBody = z.infer<typeof UpdateRepoBody>;

export const PutSecretBody = z.object({ value: z.string() });
export type PutSecretBody = z.infer<typeof PutSecretBody>;
