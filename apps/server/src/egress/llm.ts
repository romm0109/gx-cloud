import type {
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http';
import {
  PROVIDER_LABELS,
  type Provider,
} from '@graph-execution-cloud/contracts';
import {
  getAnthropicApiKey,
  getOpenAIApiKey,
  markAnthropicKeyInvalid,
  markOpenAIKeyInvalid,
} from '../modules/credentials/service.js';
import { usesLoginRelay } from '../modules/sandboxes/slice-mode.js';
import {
  AI_LIMIT_STATUSES,
  recordAiReset,
  resetFromHeaders,
} from './ai-reset.js';
import { EgressError, requireRun, type EgressDeps } from './auth.js';
import { forward, HOP_BY_HOP } from './forward.js';
import { RelayUnavailableError, type RelayAnswer } from './relay.js';

/** The answer when a Claude subscription run's slice or demo sandbox calls with no tunnel open. */
export const RELAY_UNAVAILABLE_MESSAGE =
  'The run’s login relay is not connected.';
/** The largest request body relayed (one frame holds all of it). */
const MAX_RELAYED_BODY_BYTES = 32 * 1024 * 1024;

const DROP = new Set([
  ...HOP_BY_HOP,
  'host',
  'x-api-key',
  'authorization',
  'content-length',
]);

/** One LLM route of the gateway: which runs may use it and how the user's key is sent. */
interface LlmRoute {
  /** The path prefix, e.g. `/anthropic`. */
  prefix: string;
  /** The only provider whose API key runs may use this route. */
  provider: Provider;
  upstream: (deps: EgressDeps) => string;
  getKey: typeof getAnthropicApiKey;
  markInvalid: typeof markAnthropicKeyInvalid;
  setKey: (headers: OutgoingHttpHeaders, key: string) => void;
  missingCode: string;
  missingMessage: string;
  company: string;
}

const ANTHROPIC: LlmRoute = {
  prefix: '/anthropic',
  provider: 'claude',
  upstream: (deps) => deps.config.ANTHROPIC_API_URL,
  getKey: getAnthropicApiKey,
  markInvalid: markAnthropicKeyInvalid,
  setKey: (h, key) => {
    h['x-api-key'] = key;
  },
  missingCode: 'claude_access_missing',
  missingMessage:
    'No valid Anthropic API key is saved. Add one in gx Cloud settings.',
  company: 'Anthropic',
};

const OPENAI: LlmRoute = {
  prefix: '/openai',
  provider: 'codex',
  upstream: (deps) => deps.config.OPENAI_API_URL,
  getKey: getOpenAIApiKey,
  markInvalid: markOpenAIKeyInvalid,
  setKey: (h, key) => {
    h.authorization = `Bearer ${key}`;
  },
  missingCode: 'codex_access_missing',
  missingMessage:
    'No valid OpenAI API key is saved. Add one in gx Cloud settings.',
  company: 'OpenAI',
};

/** Why a run can't use `route`: another provider, or a subscription run. */
function wrongAccessMode(
  route: LlmRoute,
  run: { provider: Provider; accessMode: string },
): string | null {
  const label = PROVIDER_LABELS[run.provider];
  if (run.provider !== route.provider)
    return `This run works with ${label}, so it can’t use the ${PROVIDER_LABELS[route.provider]} API key route.`;
  if (run.accessMode !== 'api_key')
    return `This run uses a ${label} subscription, so it signs in to ${label} itself and can’t use the API key route.`;
  return null;
}

/**
 * An LLM call in API key mode. Checks the run token and that the run may use this route, swaps
 * in the user's key and streams the request and the answer through. On a 429, 529 or 503 it
 * stores the provider's reset time on the run (`runs.ai_resets_at`). Logs only the run id,
 * method, path, status and that reset time, never headers or bodies.
 */
async function handleLlm(
  route: LlmRoute,
  req: IncomingMessage,
  res: ServerResponse,
  deps: EgressDeps,
): Promise<void> {
  const { run, sandbox } = await requireRun(deps, req);
  // A Claude subscription run's slice and demo sandboxes go through the main sandbox's login (R6).
  if (route === ANTHROPIC && usesLoginRelay(run) && sandbox.job !== 'main')
    return relay(req, res, deps, run.id, sandbox.id);
  const wrong = wrongAccessMode(route, run);
  if (wrong) throw new EgressError(403, 'wrong_access_mode', wrong);
  const apiKey = await route.getKey(deps.db, run.userId, deps.crypto);
  if (!apiKey) {
    throw new EgressError(403, route.missingCode, route.missingMessage);
  }

  const url = new URL(req.url ?? '/', 'http://egress');
  const path = url.pathname.slice(route.prefix.length) || '/';
  const base = route.upstream(deps).replace(/\/+$/, '');
  const target = new URL(`${base}${path}${url.search}`);

  const headers: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || DROP.has(k)) continue;
    headers[k] = v;
  }
  route.setKey(headers, apiKey);

  // An endpoint with a model of its own: it checks `Authorization`, and knows only that model.
  let body: Buffer | undefined;
  if (route === ANTHROPIC && deps.config.AI_MODEL) {
    headers.authorization = `Bearer ${apiKey}`;
    if (req.method === 'POST') {
      body = withModel(await readBody(req), deps.config.AI_MODEL);
      headers['content-length'] = body.length;
    }
  }

  let resetsAt: Date | null = null;
  const onStatus: Parameters<typeof forward>[4] = (s, upHeaders) => {
    if (AI_LIMIT_STATUSES.has(s)) {
      const now = deps.clock.now();
      resetsAt = resetFromHeaders(upHeaders, now);
      if (resetsAt) {
        recordAiReset(deps.db, run.id, resetsAt, now).catch((err: unknown) =>
          deps.logger.error(
            { runId: run.id, err: (err as Error).message },
            'egress: storing the AI reset time failed',
          ),
        );
      }
    }
    if (s === 401) {
      route
        .markInvalid(deps.db, run.userId)
        .catch((err: unknown) =>
          deps.logger.error(
            { runId: run.id, err: (err as Error).message },
            `egress: marking the ${route.company} key invalid failed`,
          ),
        );
    }
  };
  const status = await forward(
    req,
    res,
    target,
    headers,
    onStatus,
    undefined,
    body,
  );
  deps.logger.info(
    {
      runId: run.id,
      sandboxId: sandbox.id,
      method: req.method,
      path,
      status,
      ...(resetsAt ? { resetsAt: (resetsAt as Date).toISOString() } : {}),
    },
    `egress ${route.prefix.slice(1)}`,
  );
}

/** The request with its `model` replaced. A body that isn't a JSON object goes on as it is. */
export function withModel(body: Buffer, model: string): Buffer {
  try {
    const json = JSON.parse(body.toString('utf8')) as unknown;
    if (json && typeof json === 'object' && 'model' in json) {
      const out: Record<string, unknown> = { ...json, model };
      // Effort is for Claude models only, and a strict server refuses fields it doesn't know.
      if (out.output_config && typeof out.output_config === 'object') {
        const { effort: _effort, ...rest } = out.output_config as Record<
          string,
          unknown
        >;
        if (Object.keys(rest).length) out.output_config = rest;
        else delete out.output_config;
      }
      return Buffer.from(JSON.stringify(out));
    }
  } catch {
    /* the endpoint answers it */
  }
  return body;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_RELAYED_BODY_BYTES) {
        reject(
          new EgressError(
            413,
            'body_too_large',
            'The request body is too large.',
          ),
        );
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const unavailable = () =>
  new EgressError(503, 'relay_unavailable', RELAY_UNAVAILABLE_MESSAGE);

/**
 * `/anthropic/<path>` from a slice or demo sandbox of a Claude subscription run: sent down the
 * run's tunnel (`RelayHub`) without its auth headers, the answer streamed back as it arrives.
 * `503 relay_unavailable` when no tunnel is open. Logs only the run and sandbox ids, method,
 * path and status: never headers or bodies.
 */
async function relay(
  req: IncomingMessage,
  res: ServerResponse,
  deps: EgressDeps,
  runId: string,
  sandboxId: string,
): Promise<void> {
  const hub = deps.relay;
  const url = new URL(req.url ?? '/', 'http://egress');
  const path = url.pathname.slice(ANTHROPIC.prefix.length) || '/';
  const log = (status: number) =>
    deps.logger.info(
      { runId, sandboxId, method: req.method, path, status },
      'egress anthropic relay',
    );
  if (!hub?.has(runId)) {
    log(503);
    throw unavailable();
  }
  const body = await readBody(req);
  let answer: AsyncIterable<RelayAnswer>;
  try {
    answer = hub.request(runId, {
      method: req.method ?? 'GET',
      path: `${path}${url.search}`,
      headers: req.headers,
      body,
    });
  } catch (err) {
    if (err instanceof RelayUnavailableError) {
      log(503);
      throw unavailable();
    }
    throw err;
  }
  res.on('close', () => {
    if (!res.writableFinished) hub.cancel(runId, answer);
  });
  let status = 503;
  try {
    for await (const a of answer) {
      if (a.type === 'head') {
        status = a.status;
        res.writeHead(a.status, a.headers);
        res.flushHeaders();
        res.socket?.setNoDelay(true);
      } else if (a.type === 'chunk') {
        if (!res.headersSent) res.writeHead(200);
        res.write(a.data);
      } else break;
    }
  } catch {
    log(res.headersSent ? status : 503);
    // The tunnel broke off: before the answer started it is unavailable, after it the stream ends.
    if (!res.headersSent) throw unavailable();
    res.destroy();
    return;
  }
  if (!res.headersSent) {
    log(503);
    throw unavailable();
  }
  res.end();
  log(status);
}

/** `/anthropic/<path>`: Claude Code's calls in API key mode (Claude runs only). */
export const handleAnthropic = (
  req: IncomingMessage,
  res: ServerResponse,
  deps: EgressDeps,
) => handleLlm(ANTHROPIC, req, res, deps);

/** `/openai/<path>` → `${OPENAI_API_URL}<path>`: Codex's calls in API key mode (Codex runs only). */
export const handleOpenAI = (
  req: IncomingMessage,
  res: ServerResponse,
  deps: EgressDeps,
) => handleLlm(OPENAI, req, res, deps);
