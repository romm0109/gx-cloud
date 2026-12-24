import type { FastifyRequest } from 'fastify';

/**
 * The client's address, for per-IP rate limits and the `/oidc` forwarder. `TRUST_PROXY`:
 * - `fly`: the `Fly-Client-IP` header Fly's proxy sets (it replaces any value the client sent).
 * - `openshift`: the right-most entry of `X-Forwarded-For`, the one OpenShift's router writes
 *   (any entries left of it are the client's own).
 * - unset: the socket's address; `X-Forwarded-For` is never read, clients write it.
 * Without the header, the socket's address.
 */
export function clientIp(req: FastifyRequest): string {
  const trust = req.server.deps.config.TRUST_PROXY;
  if (trust === 'fly') {
    const header = req.headers['fly-client-ip'];
    const value = (Array.isArray(header) ? header[0] : header)?.trim();
    if (value) return value;
  }
  if (trust === 'openshift') {
    const header = req.headers['x-forwarded-for'];
    const joined = Array.isArray(header) ? header.join(',') : (header ?? '');
    const entries = joined
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const last = entries[entries.length - 1];
    if (last) return last;
  }
  return req.ip;
}
