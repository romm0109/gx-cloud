import { lookup } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import { connect, isIP, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  allowedHostsForRun,
  isAllowed,
  isPrivateAddress,
} from './allowlist.js';
import {
  cachedForRun,
  errorBody,
  runFromRequest,
  STALE_MESSAGE,
  tokenFromRequest,
  type EgressDeps,
} from './auth.js';
import { downloadsOpen, isDownloadHost } from './downloads.js';

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  407: 'Proxy Authentication Required',
  502: 'Bad Gateway',
};

function refuse(
  socket: Duplex,
  status: number,
  code: string,
  message: string,
  extra: string[] = [],
): void {
  const body = errorBody(code, message);
  const head = [
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}`,
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: close',
    ...extra,
  ];
  if (socket.writable) socket.end(`${head.join('\r\n')}\r\n\r\n${body}`);
  else socket.destroy();
}

/** `host:port` of a CONNECT target, or null when it isn't one. Brackets (IPv6) are kept off. */
export function parseTarget(
  target: string | undefined,
): { host: string; port: number } | null {
  if (!target) return null;
  const m = /^\[?([^\]\s/]+?)\]?:(\d{1,5})$/.exec(target.trim());
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  return { host: m[1]!.toLowerCase().replace(/\.$/, ''), port };
}

const hostNotAllowed = (host: string) =>
  `${host} isn't allowed. Add it to the repo's extra allowed hosts in gx Cloud settings.`;

/**
 * Whether the sandbox may reach `target`: its run's allowlist, or a download host while the
 * sandbox's download window is open (read fresh, never cached, so a close holds at once).
 */
export async function mayConnect(
  deps: Pick<EgressDeps, 'db' | 'clock'>,
  sandboxId: string,
  target: { host: string; port: number },
  list: readonly string[],
): Promise<boolean> {
  if (isAllowed(target.host, target.port, list)) return true;
  return (
    isDownloadHost(target.host, target.port) &&
    (await downloadsOpen(deps.db, sandboxId, deps.clock.now()))
  );
}

/**
 * The CONNECT proxy: lets a run reach only its allowlist, never a private address (unless
 * `EGRESS_ALLOW_PRIVATE`, or the host is one of `INTERNAL_HOSTS`), and never looks inside the
 * tunnel. DNS is resolved once and the connection goes to that address, so a name can't pass the
 * check and then point elsewhere.
 */
export async function handleConnect(
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  deps: EgressDeps,
): Promise<void> {
  clientSocket.on('error', () => clientSocket.destroy());

  const target = parseTarget(req.url);
  if (!target)
    return refuse(
      clientSocket,
      400,
      'bad_request',
      'CONNECT needs a host:port target.',
    );
  if (isIP(target.host)) {
    return refuse(
      clientSocket,
      403,
      'host_not_allowed',
      hostNotAllowed(target.host),
    );
  }

  const token = tokenFromRequest(req);
  if (!token) {
    return refuse(
      clientSocket,
      407,
      'invalid_run_token',
      'Proxy credentials are missing.',
      ['Proxy-Authenticate: Basic realm="gx"'],
    );
  }
  const r = await runFromRequest(deps, token);
  if (r.kind === 'unknown')
    return refuse(
      clientSocket,
      401,
      'invalid_run_token',
      'This run token isn’t valid.',
    );
  if (r.kind === 'stale') {
    return refuse(clientSocket, 407, 'stale_sandbox', STALE_MESSAGE, [
      'Proxy-Authenticate: Basic realm="gx"',
    ]);
  }

  const internal = deps.config.INTERNAL_HOSTS;
  const cached = await cachedForRun(deps, r, () =>
    allowedHostsForRun(deps.db, r.run.id, r.sandbox.job),
  );
  const list = [...cached, ...internal];
  const label =
    target.port === 443 ? target.host : `${target.host}:${target.port}`;
  if (!(await mayConnect(deps, r.sandbox.id, target, list))) {
    deps.logger.info(
      { runId: r.run.id, host: label },
      'egress connect refused',
    );
    return refuse(clientSocket, 403, 'host_not_allowed', hostNotAllowed(label));
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(target.host, { all: true, order: 'ipv4first' });
  } catch {
    return refuse(
      clientSocket,
      502,
      'upstream_error',
      `Couldn’t resolve ${target.host}.`,
    );
  }
  if (addresses.length === 0)
    return refuse(
      clientSocket,
      502,
      'upstream_error',
      `Couldn’t resolve ${target.host}.`,
    );
  if (
    !deps.config.EGRESS_ALLOW_PRIVATE &&
    !isAllowed(target.host, target.port, internal) &&
    addresses.some((a) => isPrivateAddress(a.address))
  ) {
    deps.logger.info(
      { runId: r.run.id, host: label },
      'egress connect refused: private address',
    );
    return refuse(
      clientSocket,
      403,
      'host_not_allowed',
      `${label} resolves to a private address, which isn't allowed.`,
    );
  }

  const { address } = addresses[0]!;
  const upstream: Socket = connect({ host: address, port: target.port });
  let established = false;
  upstream.once('connect', () => {
    established = true;
    upstream.setNoDelay(true);
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
    deps.logger.info({ runId: r.run.id, host: label }, 'egress connect');
  });
  upstream.on('error', () => {
    if (!established)
      return refuse(
        clientSocket,
        502,
        'upstream_error',
        `Couldn’t reach ${label}.`,
      );
    clientSocket.destroy();
    upstream.destroy();
  });
  upstream.on('close', (hadError) => {
    if (established && hadError) clientSocket.destroy();
  });
  clientSocket.on('close', () => upstream.destroy());
}
