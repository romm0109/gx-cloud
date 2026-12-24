export const REDACTED = '••••';

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replaces every occurrence of each secret (at least 4 characters) with `••••`.
 * Shorter secrets are ignored so ordinary text isn't mangled.
 */
export function redact(text: string, secrets: string[]): string {
  const usable = [
    ...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 4)),
  ].sort((a, b) => b.length - a.length);
  if (usable.length === 0) return text;
  const re = new RegExp(usable.map(escapeRegExp).join('|'), 'g');
  return text.replace(re, REDACTED);
}
