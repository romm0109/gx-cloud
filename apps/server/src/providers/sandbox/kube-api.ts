import { readFile } from 'node:fs/promises';
import { request } from 'node:https';

export interface KubeResponse {
  status: number;
  body: string;
}

/** One call to the cluster's API: `path` starts with `/api/...`; `body` is sent as JSON. */
export type KubeRequest = (
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
) => Promise<KubeResponse>;

const SERVICE_ACCOUNT_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';
const TIMEOUT_MS = 30_000;

/**
 * Calls the API of the cluster this process runs in, as its pod's service account. The token file
 * is read on every call, because the cluster rotates it.
 */
export function inClusterApi(
  env: Record<string, string | undefined> = process.env,
  dir: string = SERVICE_ACCOUNT_DIR,
): KubeRequest {
  const host = env.KUBERNETES_SERVICE_HOST;
  const port = env.KUBERNETES_SERVICE_PORT ?? '443';
  if (!host)
    throw new Error(
      'SANDBOX_PROVIDER=openshift works only inside the cluster: KUBERNETES_SERVICE_HOST is not set.',
    );
  return async (method, path, body) => {
    const [token, ca] = await Promise.all([
      readFile(`${dir}/token`, 'utf8'),
      readFile(`${dir}/ca.crt`),
    ]);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise<KubeResponse>((resolve, reject) => {
      const req = request(
        {
          host,
          port,
          method,
          path,
          ca,
          headers: {
            authorization: `Bearer ${token.trim()}`,
            accept: 'application/json, */*',
            ...(payload === undefined
              ? {}
              : {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(payload),
                }),
          },
          // The whole call, not only an idle socket.
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('error', reject);
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
  };
}
