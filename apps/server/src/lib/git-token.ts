/**
 * The git host's token as we keep it. GitHub's is one string that doesn't expire. GitLab's access
 * token lasts two hours and comes with a refresh token, so all of it is packed into one string,
 * stored encrypted like GitHub's, and unpacked only where a request is made.
 */

const PACKED = 'gl:';

export interface GitToken {
  access: string;
  /** Only GitLab's. */
  refresh?: string;
  /** When `access` expires, in ms since the epoch. */
  expiresAt?: number;
}

export function packGitToken(t: Required<GitToken>): string {
  return PACKED + Buffer.from(JSON.stringify(t)).toString('base64url');
}

export function unpackGitToken(token: string): GitToken {
  if (!token.startsWith(PACKED)) return { access: token };
  return JSON.parse(
    Buffer.from(token.slice(PACKED.length), 'base64url').toString('utf8'),
  ) as GitToken;
}

/**
 * GitLab ends the old access token the moment it is refreshed. Work that still holds the old one
 * (a publish that takes minutes) carries on with the token that replaced it. One server process does
 * every refresh, so memory is enough.
 */
const replacedBy = new Map<string, string>();
const MAX_REPLACED = 1000;

export function replaceGitToken(old: string, next: string): void {
  replacedBy.set(old, next);
  if (replacedBy.size > MAX_REPLACED)
    replacedBy.delete(replacedBy.keys().next().value!);
}

/** The newest token that replaced `token`, or `token` itself. */
export function currentGitToken(token: string): string {
  let t = token;
  for (
    let next = replacedBy.get(t);
    next !== undefined;
    next = replacedBy.get(t)
  )
    t = next;
  return t;
}

/** Git transfers running with each token: a refresh waits for them while the token still lasts. */
const inUse = new Map<string, number>();

/** Marks the token as used by a transfer. Call the returned function when it ends. */
export function holdGitToken(token: string): () => void {
  const t = currentGitToken(token);
  inUse.set(t, (inUse.get(t) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (inUse.get(t) ?? 1) - 1;
    if (n > 0) inUse.set(t, n);
    else inUse.delete(t);
  };
}

export const gitTokenInUse = (token: string): boolean => inUse.has(token);

/** `Basic` credentials for git over HTTPS (base64). */
export function gitBasicAuth(token: string): string {
  const t = unpackGitToken(currentGitToken(token));
  const user = t.refresh ? 'oauth2' : 'x-access-token';
  return Buffer.from(`${user}:${t.access}`).toString('base64');
}
