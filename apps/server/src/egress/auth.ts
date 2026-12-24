import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Deps } from '../deps.js';
import { lookupRunToken, type SandboxTokenKind } from '../lib/auth.js';
import { sha256 } from '../lib/crypto.js';
import type { RunRow, SandboxRow } from '../modules/sandboxes/service.js';
import type { RelayHub } from './relay.js';

/** What the gateway's handlers need. `cache` is per gateway instance. */
export type EgressDeps = Pick<
  Deps,
  'config' | 'db' | 'crypto' | 'logger' | 'clock' | 'jobs'
> & { cache: RunCache; relay?: RelayHub };

export const POSITIVE_TTL_MS = 10_000;
export const NEGATIVE_TTL_MS = 2_000;

export type RunLookup =
  | { kind: 'unknown' }
  | { kind: 'stale' }
  | {
      kind: 'ok';
      run: RunRow;
      sandbox: SandboxRow;
      key: string;
      /** The runner's own token (`run`) or its agents' (`agent`). */
      as: SandboxTokenKind;
    };

interface Entry {
  expiresAt: number;
  value: RunLookup;
  /** Filled lazily by the CONNECT proxy, lives as long as the entry. */
  allowedHosts?: Promise<string[]>;
}

/** Run token lookups by the token's SHA-256 (never the token itself). */
export class RunCache {
  readonly entries = new Map<string, Entry>();
  constructor(
    public positiveTtlMs = POSITIVE_TTL_MS,
    public negativeTtlMs = NEGATIVE_TTL_MS,
  ) {}

  get(key: string, now: number): Entry | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (e.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return e;
  }

  set(key: string, value: RunLookup, now: number): Entry {
    // Drop expired entries now and then so the map can't grow without bound.
    if (this.entries.size > 10_000) {
      for (const [k, e] of this.entries)
        if (e.expiresAt <= now) this.entries.delete(k);
    }
    const entry: Entry = {
      value,
      expiresAt:
        now + (value.kind === 'ok' ? this.positiveTtlMs : this.negativeTtlMs),
    };
    this.entries.set(key, entry);
    return entry;
  }

  clear(): void {
    this.entries.clear();
  }
}

const first = (h: string | string[] | undefined) =>
  Array.isArray(h) ? h[0] : h;

/**
 * The run token of a request, in order: `x-api-key`, `Authorization: Bearer …`,
 * `Proxy-Authorization: Basic base64('gx:<token>')`, then `Authorization: Basic` (git's own auth).
 */
export function tokenFromRequest(req: IncomingMessage): string | null {
  const apiKey = first(req.headers['x-api-key'])?.trim();
  if (apiKey) return apiKey;

  const auth = first(req.headers.authorization);
  const bearer = auth ? /^Bearer\s+(\S+)\s*$/i.exec(auth) : null;
  if (bearer) return bearer[1]!;

  const basic = (header: string | undefined) => {
    const m = header ? /^Basic\s+(\S+)\s*$/i.exec(header) : null;
    if (!m) return null;
    const decoded = Buffer.from(m[1]!, 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    const pass = i >= 0 ? decoded.slice(i + 1) : '';
    return pass || null;
  };
  return basic(first(req.headers['proxy-authorization'])) ?? basic(auth);
}

async function lookup(
  deps: EgressDeps,
  token: string,
): Promise<{ entry: Entry; key: string }> {
  const key = sha256(token).toString('hex');
  const now = deps.clock.now().getTime();
  const cached = deps.cache.get(key, now);
  if (cached) return { entry: cached, key };
  // The gateway takes both tokens; `requireRun` turns the agent token away where it doesn't belong.
  const r = await lookupRunToken(deps.db, token, { allowAgentToken: true });
  const value: RunLookup =
    r.kind === 'ok'
      ? { kind: 'ok', run: r.run, sandbox: r.sandbox, key, as: r.as }
      : r;
  return { entry: deps.cache.set(key, value, now), key };
}

/** The run behind a token, cached for 10 seconds (unknown or stale: 2 seconds). */
export async function runFromRequest(
  deps: EgressDeps,
  token: string | null,
): Promise<RunLookup> {
  if (!token) return { kind: 'unknown' };
  return (await lookup(deps, token)).entry.value;
}

/** A value cached with the token's entry (the run's allowed hosts). */
export async function cachedForRun(
  deps: EgressDeps,
  run: Extract<RunLookup, { kind: 'ok' }>,
  load: () => Promise<string[]>,
): Promise<string[]> {
  const entry = deps.cache.get(run.key, deps.clock.now().getTime());
  if (!entry) return load();
  if (!entry.allowedHosts) {
    entry.allowedHosts = load().catch((err) => {
      entry.allowedHosts = undefined;
      throw err;
    });
  }
  return entry.allowedHosts;
}

/* ---------------- Error answers ---------------- */

export class EgressError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'EgressError';
  }
}

export const STALE_MESSAGE =
  'This sandbox no longer works on the run: a newer sandbox replaced it, it was stopped, or the run ended.';

export const errorBody = (code: string, message: string) =>
  JSON.stringify({ error: { code, message } });

export function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = errorBody(code, message);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

export const RUN_TOKEN_REQUIRED_MESSAGE =
  'This route takes the sandbox’s run token, not its agents’ token.';

/**
 * Throws `401 invalid_run_token` for an unknown token and `410 stale_sandbox` for a token of an
 * older generation, a `lost` or `destroyed` sandbox, or an ended run (the rule `requireRunToken` uses).
 * With `runTokenOnly` (the git route and the login relay's tunnel, which only the runner uses),
 * an agent token gets `403 run_token_required`.
 */
export async function requireRun(
  deps: EgressDeps,
  req: IncomingMessage,
  opts: { runTokenOnly?: boolean } = {},
): Promise<Extract<RunLookup, { kind: 'ok' }>> {
  const r = await runFromRequest(deps, tokenFromRequest(req));
  if (r.kind === 'unknown')
    throw new EgressError(
      401,
      'invalid_run_token',
      'This run token isn’t valid.',
    );
  if (r.kind === 'stale') {
    throw new EgressError(410, 'stale_sandbox', STALE_MESSAGE);
  }
  if (opts.runTokenOnly && r.as !== 'run')
    throw new EgressError(403, 'run_token_required', RUN_TOKEN_REQUIRED_MESSAGE);
  return r;
}
