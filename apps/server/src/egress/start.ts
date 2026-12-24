import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { withTx } from '@graph-execution-cloud/db';
import { WebSocketServer } from 'ws';
import type { Deps } from '../deps.js';
import { resumeSliceSandboxes } from '../modules/sandboxes/pause-jobs.js';
import { isRelayHost } from '../modules/sandboxes/slice-mode.js';
import {
  EgressError,
  errorBody,
  RunCache,
  requireRun,
  sendError,
  type EgressDeps,
} from './auth.js';
import { handleGit } from './git.js';
import { handleAnthropic, handleOpenAI } from './llm.js';
import { handleConnect } from './proxy.js';
import { RelayHub, RELAY_PROBE_HEADER, validRelayProbeSignature } from './relay.js';

/** The login relay's tunnel (R6): a WebSocket upgrade from the main sandbox of a Claude subscription run. */
export const RELAY_TUNNEL_PATH = '/relay/v1/tunnel';
/** The worker's probe of a run's tunnel when the gateway runs in another process (signed). */
export const RELAY_PROBE_PATH = '/relay/v1/probe';
/** The largest relayed frame (a request body with its base64 overhead). */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

const STATUS_TEXT: Record<number, string> = {
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  410: 'Gone',
  500: 'Internal Server Error',
};

/** Answers an upgrade request with a JSON error and closes the socket. */
function refuseUpgrade(socket: Duplex, status: number, code: string, message: string): void {
  const body = errorBody(code, message);
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}\r\n` +
      'content-type: application/json\r\n' +
      `content-length: ${Buffer.byteLength(body)}\r\n` +
      'connection: close\r\n\r\n' +
      body,
  );
  // `end` flushes the answer first; a client that never closes is cut off shortly after.
  setTimeout(() => socket.destroy(), 1_000).unref();
}

export interface Egress {
  httpPort: number;
  proxyPort: number;
  /** Run token lookups; tests can clear it or change its TTLs. */
  cache: RunCache;
  /** The login relay's tunnels (R6). */
  hub: RelayHub;
  close(): Promise<void>;
  /** Same as `close` (what `main.ts` calls for every role). */
  stop(): Promise<void>;
}

type GatewayDeps = Pick<
  Deps,
  'config' | 'db' | 'crypto' | 'logger' | 'clock' | 'jobs'
> & { relay?: RelayHub };

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      server.off('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

/**
 * The egress gateway (architecture 4.4): `/anthropic/*`, `/openai/*` and `/git/*` on `EGRESS_PORT`, and the
 * HTTPS `CONNECT` proxy on `EGRESS_PROXY_PORT`. `ports` overrides both (tests pass 0).
 */
export async function startEgress(
  deps: GatewayDeps,
  ports?: { http?: number; proxy?: number },
): Promise<Egress> {
  const cache = new RunCache();
  const hub = deps.relay ?? new RelayHub(deps.logger);
  const ctx: EgressDeps = { ...deps, cache, relay: hub };
  const sockets = new Set<Duplex>();
  // A new tunnel after a recovery: the slice sandboxes paused while the relay was down go on.
  hub.onAttach = (runId) => {
    withTx(deps.db, (tx) => resumeSliceSandboxes(tx, deps, runId)).catch(
      (err: unknown) =>
        deps.logger.error(
          { runId, err: (err as Error)?.message },
          'egress: resuming the slice sandboxes failed',
        ),
    );
  };

  const fail = (res: ServerResponse, err: unknown) => {
    if (err instanceof EgressError)
      return sendError(res, err.status, err.code, err.message);
    deps.logger.error(
      { err: (err as Error)?.message },
      'egress: request failed',
    );
    sendError(
      res,
      500,
      'internal_error',
      'Something went wrong in the gateway.',
    );
  };

  const http = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '/').split('?')[0]!;
    let handler:
      | ((
          req: IncomingMessage,
          res: ServerResponse,
          deps: EgressDeps,
        ) => Promise<void>)
      | null = null;
    if (path.startsWith('/anthropic/')) handler = handleAnthropic;
    else if (path.startsWith('/openai/')) handler = handleOpenAI;
    else if (path.startsWith('/git/')) handler = handleGit;
    else if (path === RELAY_PROBE_PATH) {
      const url = new URL(req.url ?? '/', 'http://egress');
      const runId = url.searchParams.get('runId') ?? '';
      const sig = req.headers[RELAY_PROBE_HEADER];
      if (!runId || !validRelayProbeSignature(deps.config, runId, typeof sig === 'string' ? sig : undefined))
        return sendError(res, 404, 'not_found', 'Not found.');
      void hub.probe(runId).then((ok) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok }));
      });
      return;
    } else if (path === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return void res.end('ok');
    }
    if (!handler) return sendError(res, 404, 'not_found', 'Not found.');
    handler(req, res, ctx).catch((err) => fail(res, err));
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  http.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = (req.url ?? '/').split('?')[0]!;
    if (path !== RELAY_TUNNEL_PATH) return void socket.destroy();
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    (async () => {
      // Only the main sandbox's runner opens the tunnel, with its run token.
      const { run, sandbox } = await requireRun(ctx, req, { runTokenOnly: true });
      if (!isRelayHost(run, sandbox))
        throw new EgressError(
          403,
          'relay_not_allowed',
          'Only the main sandbox of a Claude subscription run opens the login relay.',
        );
      wss.handleUpgrade(req, socket, head, (ws) => {
        hub.attach(run.id, sandbox.id, ws);
      });
    })().catch((err: unknown) => {
      if (err instanceof EgressError)
        return refuseUpgrade(socket, err.status, err.code, err.message);
      deps.logger.error({ err: (err as Error)?.message }, 'egress: relay upgrade failed');
      refuseUpgrade(socket, 500, 'internal_error', 'Something went wrong in the gateway.');
    });
  });

  const proxy = createServer((_req, res) => {
    res.setHeader('allow', 'CONNECT');
    sendError(
      res,
      405,
      'method_not_allowed',
      'This port only accepts CONNECT.',
    );
  });
  proxy.on('connect', (req: IncomingMessage, socket, head: Buffer) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    handleConnect(req, socket, head, ctx).catch((err: unknown) => {
      deps.logger.error(
        { err: (err as Error)?.message },
        'egress: connect failed',
      );
      socket.destroy();
    });
  });

  const httpPort = await listen(http, ports?.http ?? deps.config.EGRESS_PORT);
  let proxyPort: number;
  try {
    proxyPort = await listen(
      proxy,
      ports?.proxy ?? deps.config.EGRESS_PROXY_PORT,
    );
  } catch (err) {
    await closeServer(http);
    throw err;
  }
  deps.logger.info({ httpPort, proxyPort }, 'egress gateway listening');

  let closing: Promise<void> | null = null;
  const close = () => {
    closing ??= (async () => {
      hub.onAttach = null;
      hub.closeAll();
      for (const s of sockets) s.destroy();
      wss.close();
      await Promise.all([closeServer(http), closeServer(proxy)]);
      cache.clear();
    })();
    return closing;
  };
  return { httpPort, proxyPort, cache, hub, close, stop: close };
}
