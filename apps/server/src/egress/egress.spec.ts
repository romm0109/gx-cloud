import { withModel } from './llm.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import {
  connect,
  createServer as createNetServer,
  type AddressInfo,
  type Server as NetServer,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import {
  agentCredentials,
  githubConnections,
  repos,
  runs,
  sandboxes,
  slices,
  withTx,
} from '@graph-execution-cloud/db';
import { WebSocket } from 'ws';
import { git } from '@graph-execution-cloud/testing';
import { and, eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { pino } from 'pino';
import { createTestDeps, type TestDeps } from '../../test/helpers.js';
import { seedRun, seedSandbox } from '../../test/runs.js';
import { endRun } from '../modules/runs/service.js';
import {
  allowedHostsForRun,
  DEFAULT_HOSTS,
  isAllowed,
  isPrivateAddress,
  SUBSCRIPTION_HOSTS,
} from './allowlist.js';
import { relayProbeSignature, RELAY_PROBE_HEADER } from './relay.js';
import { startEgress, type Egress } from './start.js';

const VALID_KEY = 'sk-ant-valid-user-key-0123456789abcdef';

let deps: TestDeps;
let egress: Egress;
const logLines: string[] = [];
const secrets: string[] = ['fake-claude-login'];
let logger: FastifyBaseLogger;
let tmp: string;

beforeAll(async () => {
  deps = await createTestDeps({ config: { EGRESS_ALLOW_PRIVATE: true } });
  const sink = new Writable({
    write(chunk, _enc, cb) {
      logLines.push(String(chunk));
      cb();
    },
  });
  logger = pino({ level: 'trace' }, sink) as unknown as FastifyBaseLogger;
  egress = await startEgress({ ...deps, logger }, { http: 0, proxy: 0 });
  tmp = mkdtempSync(join(tmpdir(), 'gx-egress-'));
});
afterAll(async () => {
  await egress?.close();
  await deps?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  // Nothing the gateway logged holds a run token, an Anthropic key or a GitHub token.
  const all = logLines.join('\n');
  expect(logLines.length).toBeGreaterThan(0);
  for (const s of secrets) expect(all).not.toContain(s);
});

const codeOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string } }).error.code;

const http = () => `http://127.0.0.1:${egress.httpPort}`;

async function setAnthropicKey(userId: string, key: string) {
  const enc = deps.crypto.encrypt(JSON.stringify({ api_key: key }));
  await deps.db
    .update(agentCredentials)
    .set({
      ciphertext: enc.ciphertext,
      encryptionKeyVersion: enc.keyVersion,
      status: 'valid',
    })
    .where(
      and(
        eq(agentCredentials.userId, userId),
        eq(agentCredentials.provider, 'anthropic'),
      ),
    );
}

/** A seeded `api_key` run with a valid Anthropic key and a sandbox. */
async function activeRun(
  opts: { accessMode?: 'api_key' | 'subscription'; key?: string } = {},
) {
  const seeded = await seedRun(deps, {
    accessMode: opts.accessMode,
    status: 'running',
  });
  const key = opts.key ?? VALID_KEY;
  await setAnthropicKey(seeded.user.id, key);
  const { sandbox, token, agentToken } = await seedSandbox(
    deps,
    seeded.run.id,
    {
      status: 'running',
    },
  );
  secrets.push(token, agentToken, key, seeded.githubToken);
  return { ...seeded, sandbox, token, agentToken, key };
}

const messageBody = JSON.stringify({
  model: 'claude-sonnet-5-5',
  max_tokens: 10,
  stream: true,
  messages: [],
});

function callMessages(token: string, base = http()) {
  return fetch(`${base}/anthropic/v1/messages`, {
    method: 'POST',
    headers: {
      'x-api-key': token,
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    },
    body: messageBody,
  });
}

describe('/anthropic', () => {
  it('forwards with the user’s key and streams the SSE answer', async () => {
    const { token } = await activeRun();
    const before = deps.fakes.anthropic.requests.length;
    const res = await callMessages(token);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('event: message_start');
    expect(text).toContain('event: message_stop');
    const reqs = deps.fakes.anthropic.requests.slice(before);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({ path: '/v1/messages', apiKey: VALID_KEY });
    expect(reqs[0]!.body).toMatchObject({ model: 'claude-sonnet-5-5' });
  });

  it('passes each chunk on before upstream ends (no buffering)', async () => {
    let finish!: () => void;
    const upstreamDone = new Promise<void>((r) => (finish = r));
    let seenKey: string | undefined;
    const slow: Server = createHttpServer((req, res) => {
      seenKey = req.headers['x-api-key'] as string;
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {}\n\n');
      void upstreamDone.then(() =>
        res.end('event: message_stop\ndata: {}\n\n'),
      );
    });
    await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
    const gw = await startEgress(
      { ...deps, logger, config: { ...deps.config, ANTHROPIC_API_URL: url } },
      { http: 0, proxy: 0 },
    );
    try {
      const { token } = await activeRun();
      const res = await callMessages(token, `http://127.0.0.1:${gw.httpPort}`);
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain('message_start');
      expect(seenKey).toBe(VALID_KEY);
      finish();
      let rest = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        rest += new TextDecoder().decode(value);
      }
      expect(rest).toContain('message_stop');
    } finally {
      finish();
      await gw.close();
      slow.closeAllConnections();
      await new Promise<void>((r) => slow.close(() => r()));
    }
  });

  it('with AI_MODEL: asks for that model, and sends the key the way other servers read it', async () => {
    let seen: { auth?: string; body?: unknown } = {};
    const own: Server = createHttpServer((req, res) => {
      let text = '';
      req.on('data', (c) => (text += c));
      req.on('end', () => {
        seen = { auth: req.headers.authorization, body: JSON.parse(text) };
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((r) => own.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(own.address() as AddressInfo).port}`;
    const gw = await startEgress(
      {
        ...deps,
        logger,
        config: {
          ...deps.config,
          ANTHROPIC_API_URL: url,
          AI_MODEL: 'local-model',
        },
      },
      { http: 0, proxy: 0 },
    );
    try {
      const { token, key } = await activeRun({ key: 'any-format' });
      const res = await callMessages(token, `http://127.0.0.1:${gw.httpPort}`);
      expect(res.status).toBe(200);
      await res.text();
      expect(seen.auth).toBe(`Bearer ${key}`);
      expect(seen.body).toEqual({
        ...JSON.parse(messageBody),
        model: 'local-model',
      });
    } finally {
      await gw.close();
      own.closeAllConnections();
      await new Promise<void>((r) => own.close(() => r()));
    }
  });

  it('leaves the effort out for an own model, and keeps the rest of output_config', () => {
    const send = (body: object) =>
      JSON.parse(
        withModel(Buffer.from(JSON.stringify(body)), 'local').toString(),
      );
    expect(send({ model: 'opus', output_config: { effort: 'high' } })).toEqual({
      model: 'local',
    });
    expect(
      send({
        model: 'opus',
        output_config: { effort: 'high', format: { type: 'json_schema' } },
      }),
    ).toEqual({
      model: 'local',
      output_config: { format: { type: 'json_schema' } },
    });
  });

  it('takes the agents’ token as well as the run token', async () => {
    const { agentToken } = await activeRun();
    const res = await callMessages(agentToken);
    expect(res.status).toBe(200);
    await res.text();
  });

  it('refuses a missing or unknown token with 401 invalid_run_token', async () => {
    const none = await fetch(`${http()}/anthropic/v1/messages`, {
      method: 'POST',
      body: '{}',
    });
    expect(none.status).toBe(401);
    expect(await codeOf(none)).toBe('invalid_run_token');
    const unknown = await callMessages('gxr_not-a-real-token');
    expect(unknown.status).toBe(401);
    expect(await codeOf(unknown)).toBe('invalid_run_token');
  });

  it('stops working within 10 seconds of the run ending → 410 stale_sandbox', async () => {
    const { token, run } = await activeRun();
    expect((await callMessages(token)).status).toBe(200);
    await withTx(deps.db, (tx) =>
      endRun(tx, deps, run.id, {
        status: 'cancelled',
        endReason: 'user_cancelled',
        endDetail: null,
      }),
    );
    // Still cached for up to 10 seconds.
    expect((await callMessages(token)).status).toBe(200);
    deps.clock.advance(10_001);
    const res = await callMessages(token);
    expect(res.status).toBe(410);
    expect(await codeOf(res)).toBe('stale_sandbox');
  });

  it('stops working once a newer sandbox replaces this one', async () => {
    const { token, run } = await activeRun();
    expect((await callMessages(token)).status).toBe(200);
    const next = await seedSandbox(deps, run.id, {
      generation: 2,
      status: 'running',
    });
    secrets.push(next.token);
    deps.clock.advance(10_001);
    const res = await callMessages(token);
    expect(res.status).toBe(410);
    expect(await codeOf(res)).toBe('stale_sandbox');
    expect((await callMessages(next.token)).status).toBe(200);
  });

  it('refuses a lost sandbox’s token → 410 stale_sandbox', async () => {
    const { token, sandbox } = await activeRun();
    await deps.db
      .update(sandboxes)
      .set({ status: 'lost' })
      .where(eq(sandboxes.id, sandbox.id));
    deps.clock.advance(10_001);
    const res = await callMessages(token);
    expect(res.status).toBe(410);
    expect(await codeOf(res)).toBe('stale_sandbox');
  });

  it('refuses the main sandbox of a subscription run with 403 wrong_access_mode (it has its own login)', async () => {
    const { token } = await activeRun({ accessMode: 'subscription' });
    const res = await callMessages(token);
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('wrong_access_mode');
  });

  it('answers 403 claude_access_missing when no valid key is saved', async () => {
    const { token, user } = await activeRun();
    await deps.db
      .update(agentCredentials)
      .set({ status: 'invalid' })
      .where(eq(agentCredentials.userId, user.id));
    const res = await callMessages(token);
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('claude_access_missing');
  });

  it('marks the credential invalid when Anthropic answers 401', async () => {
    const { token, user } = await activeRun({
      key: 'sk-ant-revoked-key-0123456789',
    });
    const res = await callMessages(token);
    expect(res.status).toBe(401);
    await res.text();
    await vi.waitFor(async () => {
      const [row] = await deps.db
        .select()
        .from(agentCredentials)
        .where(eq(agentCredentials.userId, user.id));
      expect(row!.status).toBe('invalid');
    });
  });

  it('answers 502 upstream_error when Anthropic is unreachable', async () => {
    const gw = await startEgress(
      {
        ...deps,
        logger,
        config: { ...deps.config, ANTHROPIC_API_URL: 'http://127.0.0.1:1' },
      },
      { http: 0, proxy: 0 },
    );
    try {
      const { token } = await activeRun();
      const res = await callMessages(token, `http://127.0.0.1:${gw.httpPort}`);
      expect(res.status).toBe(502);
      expect(await codeOf(res)).toBe('upstream_error');
    } finally {
      await gw.close();
    }
  });
});

const OPENAI_KEY = 'sk-valid-user-openai-key-0123456789';

async function setOpenAIKey(userId: string, key: string) {
  const enc = deps.crypto.encrypt(JSON.stringify({ api_key: key }));
  await deps.db.insert(agentCredentials).values({
    userId,
    provider: 'openai',
    ciphertext: enc.ciphertext,
    encryptionKeyVersion: enc.keyVersion,
    hint: key.slice(-4),
  });
}

/** A seeded Codex run with a valid OpenAI key and a sandbox. */
async function codexRun(
  opts: { accessMode?: 'api_key' | 'subscription'; key?: string } = {},
) {
  const seeded = await seedRun(deps, {
    provider: 'codex',
    accessMode: opts.accessMode,
    status: 'running',
  });
  const key = opts.key ?? OPENAI_KEY;
  await setOpenAIKey(seeded.user.id, key);
  const { sandbox, token } = await seedSandbox(deps, seeded.run.id, {
    status: 'running',
  });
  secrets.push(token, key, seeded.githubToken);
  return { ...seeded, sandbox, token, key };
}

const callModels = (token: string, base = http()) =>
  fetch(`${base}/openai/models`, {
    headers: { authorization: `Bearer ${token}` },
  });

describe('/openai', () => {
  it('forwards /openai/models to OPENAI_API_URL with Bearer <user key>', async () => {
    const { token } = await codexRun();
    const before = deps.fakes.openai.requests.length;
    const res = await callModels(token);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { object: string }).object).toBe('list');
    const reqs = deps.fakes.openai.requests.slice(before);
    expect(reqs).toEqual([{ path: '/v1/models', apiKey: OPENAI_KEY }]);
    expect(logLines.join('\n')).toContain('"path":"/models"');
  });

  it('refuses a Codex API key token on /anthropic with 403 wrong_access_mode', async () => {
    const { token } = await codexRun();
    const res = await callMessages(token);
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('wrong_access_mode');
  });

  it('refuses a Claude token on /openai with 403 wrong_access_mode', async () => {
    const { token } = await activeRun();
    const res = await callModels(token);
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('wrong_access_mode');
  });

  it('refuses a Codex subscription run with 403 wrong_access_mode', async () => {
    const { token } = await codexRun({ accessMode: 'subscription' });
    const res = await callModels(token);
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('wrong_access_mode');
  });

  it('answers 403 codex_access_missing when no valid OpenAI key is saved', async () => {
    const { token, user } = await codexRun();
    await deps.db
      .update(agentCredentials)
      .set({ status: 'invalid' })
      .where(
        and(
          eq(agentCredentials.userId, user.id),
          eq(agentCredentials.provider, 'openai'),
        ),
      );
    const res = await callModels(token);
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('codex_access_missing');
  });

  it('marks the OpenAI key invalid when OpenAI answers 401', async () => {
    const { token, user } = await codexRun({
      key: 'sk-revoked-openai-key-0123456789',
    });
    const res = await callModels(token);
    expect(res.status).toBe(401);
    await res.text();
    await vi.waitFor(async () => {
      const rows = await deps.db
        .select()
        .from(agentCredentials)
        .where(eq(agentCredentials.userId, user.id));
      expect(rows.find((r) => r.provider === 'openai')!.status).toBe('invalid');
      // The Anthropic key isn't touched.
      expect(rows.find((r) => r.provider === 'anthropic')!.status).toBe(
        'valid',
      );
    });
  });
});

describe('/git', () => {
  let n = 0;
  /** A run whose repo exists on the fake GitHub, readable with the user's token. */
  async function gitRun() {
    const r = await activeRun();
    const [owner, name] = r.repo.fullName.split('/') as [string, string];
    const login = `${owner}-user`;
    deps.fakes.github.addUser({
      id: 700_000 + ++n,
      login,
      token: r.githubToken,
    });
    await deps.fakes.github.addRepo({
      owner,
      name,
      access: { [login]: 'push' },
      files: { 'README.md': '# hi\n' },
    });
    return { ...r, owner, name };
  }

  it('clones the run’s repo with the user’s GitHub token', async () => {
    const { token, owner, name } = await gitRun();
    const dest = join(tmp, `clone-${n}`);
    await git([
      '-c',
      `http.extraHeader=Authorization: Bearer ${token}`,
      'clone',
      '--quiet',
      `${http()}/git/${owner.toUpperCase()}/${name}.git`,
      dest,
    ]);
    expect(await git(['log', '--oneline'], { cwd: dest })).not.toBe('');
    // And fetch.
    await git(
      [
        '-c',
        `http.extraHeader=Authorization: Bearer ${token}`,
        'fetch',
        '--quiet',
        'origin',
      ],
      { cwd: dest },
    );
  });

  it('refuses the agents’ token with 403 run_token_required: only the runner clones', async () => {
    const { agentToken, owner, name } = await gitRun();
    const res = await fetch(
      `${http()}/git/${owner}/${name}.git/info/refs?service=git-upload-pack`,
      { headers: { authorization: `Bearer ${agentToken}` } },
    );
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('run_token_required');
  });

  it('refuses a repo that isn’t in the run with 403 repo_not_in_run', async () => {
    const { token } = await gitRun();
    const res = await fetch(
      `${http()}/git/acme/other.git/info/refs?service=git-upload-pack`,
      {
        headers: { authorization: `Bearer ${token}` },
      },
    );
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('repo_not_in_run');
  });

  it('an upstream 401 revokes the connection, leaves the run running and answers the sandbox 403', async () => {
    const r = await gitRun();
    deps.fakes.github.revokeToken(r.githubToken);
    const res = await fetch(
      `${http()}/git/${r.owner}/${r.name}.git/info/refs?service=git-upload-pack`,
      {
        headers: { authorization: `Bearer ${r.token}` },
      },
    );
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('github_revoked');
    const [conn] = await deps.db
      .select()
      .from(githubConnections)
      .where(eq(githubConnections.userId, r.user.id));
    expect(conn!.status).toBe('revoked');
    const [run] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, r.run.id));
    expect(run).toMatchObject({ status: r.run.status, endReason: null });
  });

  it('an upstream 404 (the repo is gone) records repo_access_lost and the repo on the run, the connection stays connected', async () => {
    const r = await gitRun();
    const fullName = `${r.owner}/${r.name}`;
    deps.fakes.github.deleteRepo(fullName);
    const res = await fetch(
      `${http()}/git/${r.owner}/${r.name}.git/info/refs?service=git-upload-pack`,
      { headers: { authorization: `Bearer ${r.token}` } },
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as {
      error: { code: string; message: string };
    };
    expect(body.error).toEqual(
      expect.objectContaining({
        code: 'repo_access_lost',
        message: `We lost access to ${r.repo.fullName}. Restore access within 7 days to get your PRs.`,
      }),
    );
    const [run] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, r.run.id));
    expect(run).toMatchObject({
      status: r.run.status,
      endReason: null,
      githubHoldReason: 'repo_access_lost',
      githubHoldRepo: r.repo.fullName,
    });
    // Blocked, so Try again and the hourly check_repo_access find the run (R4.5).
    expect(run!.githubBlockedAt).toEqual(deps.clock.now());
    const [conn] = await deps.db
      .select()
      .from(githubConnections)
      .where(eq(githubConnections.userId, r.user.id));
    expect(conn!.status).toBe('active');
  });

  it('refuses pushes with 403 push_not_allowed', async () => {
    const { token, owner, name } = await gitRun();
    const base = `${http()}/git/${owner}/${name}.git`;
    const refs = await fetch(`${base}/info/refs?service=git-receive-pack`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(refs.status).toBe(403);
    expect(await codeOf(refs)).toBe('push_not_allowed');
    const post = await fetch(`${base}/git-receive-pack`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/x-git-receive-pack-request',
      },
      body: '0000',
    });
    expect(post.status).toBe(403);
    expect(await codeOf(post)).toBe('push_not_allowed');

    const dest = join(tmp, `push-${n}`);
    const header = `http.extraHeader=Authorization: Bearer ${token}`;
    await git(['-c', header, 'clone', '--quiet', base, dest]);
    writeFileSync(join(dest, 'x.txt'), 'x');
    await git(['add', '-A'], { cwd: dest });
    await git(['commit', '--quiet', '-m', 'x'], { cwd: dest });
    await expect(
      git(['-c', header, 'push', 'origin', 'HEAD:refs/heads/evil'], {
        cwd: dest,
      }),
    ).rejects.toThrow(/403/);
  });
});

/* ---------------- CONNECT ---------------- */

interface ConnectResult {
  status: number;
  head: string;
  body: string;
  socket: import('node:net').Socket;
}

function rawConnect(
  proxyPort: number,
  target: string,
  token?: string,
): Promise<ConnectResult> {
  return new Promise((resolve, reject) => {
    const socket = connect(proxyPort, '127.0.0.1');
    const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`];
    if (token)
      lines.push(
        `Proxy-Authorization: Basic ${Buffer.from(`gx:${token}`).toString('base64')}`,
      );
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    let buf = Buffer.alloc(0);
    const onData = (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) return;
      const head = buf.subarray(0, i).toString();
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]);
      if (status === 200) {
        socket.off('data', onData);
        return resolve({
          status,
          head,
          body: buf.subarray(i + 4).toString(),
          socket,
        });
      }
      const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
      if (buf.length >= i + 4 + length) {
        socket.off('data', onData);
        resolve({
          status,
          head,
          body: buf.subarray(i + 4, i + 4 + length).toString(),
          socket,
        });
      }
    };
    socket.on('data', onData);
    socket.on('error', reject);
  });
}

describe('CONNECT proxy', () => {
  let echo: NetServer;
  let echoPort: number;

  beforeAll(async () => {
    echo = createNetServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r));
    echoPort = (echo.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((r) => echo.close(() => r()));
  });

  async function proxyRun(
    opts: { accessMode?: 'api_key' | 'subscription' } = {},
  ) {
    const r = await activeRun(opts);
    await deps.db
      .update(repos)
      .set({ allowedHosts: [`localhost:${echoPort}`] })
      .where(eq(repos.id, r.repo.id));
    return r;
  }

  it('tunnels bytes both ways to an allowed host', async () => {
    const { token } = await proxyRun();
    const c = await rawConnect(
      egress.proxyPort,
      `localhost:${echoPort}`,
      token,
    );
    expect(c.status).toBe(200);
    const echoed = await new Promise<string>((resolve) => {
      c.socket.once('data', (d) => resolve(d.toString()));
      c.socket.write('hello through the tunnel');
    });
    expect(echoed).toBe('hello through the tunnel');
    c.socket.destroy();
  });

  it('takes the agents’ token too (the agents’ package tools use the proxy)', async () => {
    const { agentToken } = await proxyRun();
    const c = await rawConnect(
      egress.proxyPort,
      `localhost:${echoPort}`,
      agentToken,
    );
    expect(c.status).toBe(200);
    c.socket.destroy();
  });

  it('refuses an unlisted host with 403 host_not_allowed', async () => {
    const { token } = await proxyRun();
    const c = await rawConnect(egress.proxyPort, 'evil.example.com:443', token);
    expect(c.status).toBe(403);
    expect(JSON.parse(c.body).error).toEqual({
      code: 'host_not_allowed',
      message:
        "evil.example.com isn't allowed. Add it to the repo's extra allowed hosts in gx Cloud settings.",
    });
    // The right host on another port isn't allowed either.
    const other = await rawConnect(
      egress.proxyPort,
      `localhost:${echoPort + 1}`,
      token,
    );
    expect(other.status).toBe(403);
  });

  it('refuses the download hosts (GitHub) while the sandbox’s download window is shut', async () => {
    const { token } = await proxyRun();
    const c = await rawConnect(egress.proxyPort, 'github.com:443', token);
    expect(c.status).toBe(403);
    expect(JSON.parse(c.body).error.code).toBe('host_not_allowed');
  });

  it('refuses IP literals', async () => {
    const { token } = await proxyRun();
    const c = await rawConnect(
      egress.proxyPort,
      `127.0.0.1:${echoPort}`,
      token,
    );
    expect(c.status).toBe(403);
    expect(JSON.parse(c.body).error.code).toBe('host_not_allowed');
  });

  it('asks for credentials with 407 when there are none', async () => {
    const c = await rawConnect(egress.proxyPort, `localhost:${echoPort}`);
    expect(c.status).toBe(407);
    expect(c.head).toContain('Proxy-Authenticate: Basic realm="gx"');
  });

  it('refuses an ended run’s token', async () => {
    const { token, run } = await proxyRun();
    await withTx(deps.db, (tx) =>
      endRun(tx, deps, run.id, {
        status: 'cancelled',
        endReason: 'user_cancelled',
        endDetail: null,
      }),
    );
    deps.clock.advance(10_001);
    const c = await rawConnect(
      egress.proxyPort,
      `localhost:${echoPort}`,
      token,
    );
    expect(c.status).toBe(407);
    expect(JSON.parse(c.body).error.code).toBe('stale_sandbox');
  });

  it('refuses a name resolving to a private address unless EGRESS_ALLOW_PRIVATE', async () => {
    const gw = await startEgress(
      {
        ...deps,
        logger,
        config: { ...deps.config, EGRESS_ALLOW_PRIVATE: false },
      },
      { http: 0, proxy: 0 },
    );
    try {
      const { token } = await proxyRun();
      const c = await rawConnect(gw.proxyPort, `localhost:${echoPort}`, token);
      expect(c.status).toBe(403);
      expect(JSON.parse(c.body).error.code).toBe('host_not_allowed');
    } finally {
      await gw.close();
    }
  });

  it('reaches an INTERNAL_HOSTS host on its private address, from any run, and no other port of it', async () => {
    const gw = await startEgress(
      {
        ...deps,
        logger,
        config: {
          ...deps.config,
          EGRESS_ALLOW_PRIVATE: false,
          INTERNAL_HOSTS: [`localhost:${echoPort}`],
        },
      },
      { http: 0, proxy: 0 },
    );
    try {
      const { token } = await activeRun();
      const c = await rawConnect(gw.proxyPort, `localhost:${echoPort}`, token);
      expect(c.status).toBe(200);
      c.socket.destroy();
      expect(
        (await rawConnect(gw.proxyPort, 'localhost:1', token)).status,
      ).toBe(403);
    } finally {
      await gw.close();
    }
  });

  it('answers normal requests on the proxy port with 405', async () => {
    const res = await fetch(`http://127.0.0.1:${egress.proxyPort}/`);
    expect(res.status).toBe(405);
  });
});

describe('allowedHostsForRun', () => {
  it('gives a Codex subscription run exactly the OpenAI hosts and no Anthropic host', async () => {
    const { run } = await codexRun({ accessMode: 'subscription' });
    const hosts = await allowedHostsForRun(deps.db, run.id);
    const extra = hosts.filter(
      (h) =>
        !(DEFAULT_HOSTS as readonly string[]).includes(h) &&
        h !== 'registry.example.com',
    );
    expect(extra.sort()).toEqual(
      ['api.openai.com', 'auth.openai.com', 'chatgpt.com'].sort(),
    );
    for (const h of SUBSCRIPTION_HOSTS.claude) expect(hosts).not.toContain(h);
  });

  it('gives a Claude subscription run only the Anthropic hosts', async () => {
    const { run } = await activeRun({ accessMode: 'subscription' });
    const hosts = await allowedHostsForRun(deps.db, run.id);
    for (const h of SUBSCRIPTION_HOSTS.claude) expect(hosts).toContain(h);
    for (const h of SUBSCRIPTION_HOSTS.codex) expect(hosts).not.toContain(h);
  });

  it('gives API key runs no provider hosts', async () => {
    for (const { run } of [await activeRun(), await codexRun()]) {
      const hosts = await allowedHostsForRun(deps.db, run.id);
      for (const h of [
        ...SUBSCRIPTION_HOSTS.claude,
        ...SUBSCRIPTION_HOSTS.codex,
      ])
        expect(hosts).not.toContain(h);
    }
  });
});

describe('allowlist helpers', () => {
  it('matches host and port exactly', () => {
    const list = [
      ...DEFAULT_HOSTS,
      'registry.example.com',
      'git.example.com:8443',
    ];
    expect(isAllowed('registry.npmjs.org', 443, list)).toBe(true);
    expect(isAllowed('REGISTRY.npmjs.org', 443, list)).toBe(true);
    expect(isAllowed('registry.npmjs.org', 80, list)).toBe(false);
    expect(isAllowed('evil.registry.npmjs.org', 443, list)).toBe(false);
    expect(isAllowed('git.example.com', 8443, list)).toBe(true);
    expect(isAllowed('git.example.com', 443, list)).toBe(false);
    expect(isAllowed('api.anthropic.com', 443, list)).toBe(false);
  });

  it('knows private addresses', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of [
      '8.8.8.8',
      '172.32.0.1',
      '100.128.0.1',
      '104.16.0.1',
      '2606:4700::1111',
      '::ffff:8.8.8.8',
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });
});

/* ---------------- The login relay (R6) ---------------- */

const FAKE_LOGIN = 'fake-claude-login';

/** A Claude subscription run past planning: its main sandbox and one slice sandbox. */
async function relayRun(opts: { provider?: 'claude' | 'codex' } = {}) {
  const seeded = await seedRun(deps, {
    provider: opts.provider ?? 'claude',
    accessMode: 'subscription',
    status: 'running',
  });
  const main = await seedSandbox(deps, seeded.run.id, { status: 'running' });
  secrets.push(main.agentToken);
  const [slice] = await deps.db
    .insert(slices)
    .values({ runId: seeded.run.id, seq: 1, title: 'S1', summary: 'slice 1' })
    .returning();
  const sliceBox = await seedSandbox(deps, seeded.run.id, {
    status: 'running',
    job: 'slice',
    sliceId: slice!.id,
  });
  secrets.push(main.token, sliceBox.token, seeded.githubToken);
  return { ...seeded, main, slice: sliceBox };
}

const wsUrl = () => `ws://127.0.0.1:${egress.httpPort}/relay/v1/tunnel`;

/** Opens a tunnel: `open` with its socket, or the HTTP status the gateway refused it with. */
function openTunnel(
  token: string,
): Promise<{ status: 'open'; ws: WebSocket } | { status: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl(), {
      headers: { authorization: `Bearer ${token}` },
    });
    ws.once('open', () => resolve({ status: 'open', ws }));
    ws.once('unexpected-response', (_req, res) => {
      resolve({ status: res.statusCode ?? 0 });
      res.resume();
      ws.terminate();
    });
    ws.once('error', () => resolve({ status: -1 }));
  });
}

interface SeenFrame {
  id: string;
  type: string;
  method?: string;
  path?: string;
  headers?: Record<string, string | string[]>;
  bodyB64?: string;
}

/**
 * The main sandbox's side of a tunnel, as the runner does it: each request goes to the fake
 * Anthropic with the login added, and the answer is streamed back chunk by chunk.
 */
function serveAsMain(ws: WebSocket, seen: SeenFrame[] = []): SeenFrame[] {
  ws.on('message', async (data) => {
    const frame = JSON.parse(String(data)) as SeenFrame;
    seen.push(frame);
    if (frame.type === 'probe')
      return ws.send(JSON.stringify({ id: frame.id, type: 'probe_ok' }));
    if (frame.type !== 'request') return;
    const res = await fetch(`${deps.fakes.anthropic.url}${frame.path}`, {
      method: frame.method,
      headers: {
        ...(frame.headers as Record<string, string>),
        authorization: `Bearer ${FAKE_LOGIN}`,
      },
      body: Buffer.from(frame.bodyB64 ?? '', 'base64'),
    });
    ws.send(
      JSON.stringify({
        id: frame.id,
        type: 'response_head',
        status: res.status,
        headers: Object.fromEntries(res.headers),
      }),
    );
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>)
      ws.send(
        JSON.stringify({
          id: frame.id,
          type: 'chunk',
          dataB64: Buffer.from(chunk).toString('base64'),
        }),
      );
    ws.send(JSON.stringify({ id: frame.id, type: 'end' }));
  });
  return seen;
}

/** A slice sandbox's Claude call, as Claude Code makes it with `ANTHROPIC_AUTH_TOKEN`. */
const callAsSlice = (token: string) =>
  fetch(`${http()}/anthropic/v1/messages`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      cookie: 'session=abc',
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    },
    body: messageBody,
  });

describe('the login relay', () => {
  it('opens a tunnel only for the main sandbox of a Claude subscription run (403 for anything else)', async () => {
    const r = await relayRun();
    expect((await openTunnel(r.slice.token)).status).toBe(403);
    const apiKey = await activeRun();
    expect((await openTunnel(apiKey.token)).status).toBe(403);
    const codex = await relayRun({ provider: 'codex' });
    expect((await openTunnel(codex.main.token)).status).toBe(403);
    expect((await openTunnel('gxr_not_a_token_0123456789')).status).toBe(401);
    // Only the runner opens the tunnel: the main sandbox's agents' token is refused.
    expect((await openTunnel(r.main.agentToken)).status).toBe(403);
    const ok = await openTunnel(r.main.token);
    expect(ok.status).toBe('open');
    if (ok.status === 'open') ok.ws.terminate();
  });

  it('relays a slice sandbox’s call through the tunnel and streams the answer back', async () => {
    const r = await relayRun();
    const t = await openTunnel(r.main.token);
    if (t.status !== 'open') throw new Error(`tunnel refused: ${t.status}`);
    const seen = serveAsMain(t.ws);
    const before = deps.fakes.anthropic.requests.length;
    const res = await callAsSlice(r.slice.token);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('event: message_start');
    expect(text).toContain('event: message_stop');
    // Anthropic got the login, which only the main sandbox added.
    const reqs = deps.fakes.anthropic.requests.slice(before);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({
      path: '/v1/messages',
      authToken: FAKE_LOGIN,
    });
    // The tunnel got the call without the slice's token, auth headers or cookies.
    const req = seen.find((f) => f.type === 'request')!;
    expect(req).toMatchObject({ method: 'POST', path: '/v1/messages' });
    const sent = JSON.stringify(req.headers);
    expect(req.headers!.authorization).toBeUndefined();
    expect(req.headers!['x-api-key']).toBeUndefined();
    expect(req.headers!.cookie).toBeUndefined();
    expect(sent).not.toContain(r.slice.token);
    expect(sent).not.toContain(FAKE_LOGIN);
    t.ws.terminate();
  });

  it('answers 503 relay_unavailable when the run has no tunnel', async () => {
    const r = await relayRun();
    const res = await callAsSlice(r.slice.token);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      error: { code: 'relay_unavailable' },
    });
  });

  it('a second tunnel replaces the first, which is closed', async () => {
    const r = await relayRun();
    const first = await openTunnel(r.main.token);
    if (first.status !== 'open') throw new Error('refused');
    const closed = new Promise<number>((res) =>
      first.ws.once('close', (code) => res(code)),
    );
    const firstSeen = serveAsMain(first.ws);
    const second = await openTunnel(r.main.token);
    if (second.status !== 'open') throw new Error('refused');
    expect(await closed).toBe(4000);
    const secondSeen = serveAsMain(second.ws);
    const res = await callAsSlice(r.slice.token);
    expect(res.status).toBe(200);
    await res.text();
    expect(firstSeen.filter((f) => f.type === 'request')).toHaveLength(0);
    expect(secondSeen.filter((f) => f.type === 'request')).toHaveLength(1);
    second.ws.terminate();
  });

  it('probes a tunnel: in process, and through the signed probe route', async () => {
    const r = await relayRun();
    expect(await egress.hub.probe(r.run.id, 500)).toBe(false);
    const t = await openTunnel(r.main.token);
    if (t.status !== 'open') throw new Error('refused');
    serveAsMain(t.ws);
    expect(await egress.hub.probe(r.run.id, 2000)).toBe(true);

    const url = `${http()}/relay/v1/probe?runId=${r.run.id}`;
    expect((await fetch(url)).status).toBe(404);
    const signed = await fetch(url, {
      headers: {
        [RELAY_PROBE_HEADER]: relayProbeSignature(deps.config, r.run.id),
      },
    });
    expect(await signed.json()).toEqual({ ok: true });
    t.ws.terminate();
  });

  it('a slice sandbox of a subscription run can’t reach Anthropic’s hosts through the proxy', async () => {
    const r = await relayRun();
    const main = await allowedHostsForRun(deps.db, r.run.id, 'main');
    const slice = await allowedHostsForRun(deps.db, r.run.id, 'slice');
    for (const h of SUBSCRIPTION_HOSTS.claude) {
      expect(main).toContain(h);
      expect(slice).not.toContain(h);
    }
  });
});

describe('AI provider limits', () => {
  /** What the upstream stub answers next. */
  let next: { status: number; headers: Record<string, string> } = {
    status: 200,
    headers: {},
  };
  let stub: Server;
  let gw: Egress;
  const base = () => `http://127.0.0.1:${gw.httpPort}`;

  beforeAll(async () => {
    stub = createHttpServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(next.status, {
          'content-type': 'application/json',
          ...next.headers,
        });
        res.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'rate_limit_error', message: 'limit' },
          }),
        );
      });
    });
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    gw = await startEgress(
      {
        ...deps,
        logger,
        config: {
          ...deps.config,
          ANTHROPIC_API_URL: url,
          OPENAI_API_URL: `${url}/v1`,
        },
      },
      { http: 0, proxy: 0 },
    );
  });
  afterAll(async () => {
    await gw?.close();
    await new Promise<void>((r) => (stub ? stub.close(() => r()) : r()));
  });

  const resetOf = async (runId: string) =>
    (
      await deps.db
        .select({ at: runs.aiResetsAt })
        .from(runs)
        .where(eq(runs.id, runId))
    )[0]!.at;

  async function answer(
    token: string,
    status: number,
    headers: Record<string, string>,
    call = callMessages,
  ) {
    next = { status, headers };
    const res = await call(token, base());
    expect(res.status).toBe(status);
    // Streamed to the client as it is: the headers too.
    for (const [k, v] of Object.entries(headers))
      expect(res.headers.get(k)).toBe(v);
    await res.text();
  }

  it('stores the reset of a 429 from anthropic-ratelimit-unified-reset, and logs no headers', async () => {
    const { run, token } = await activeRun();
    const reset = Math.floor(deps.clock.now().getTime() / 1000) + 3600;
    const from = logLines.length;
    await answer(token, 429, {
      'anthropic-ratelimit-unified-reset': String(reset),
    });
    await vi.waitFor(async () =>
      expect(await resetOf(run.id)).toEqual(new Date(reset * 1000)),
    );
    await vi.waitFor(() => {
      const line = logLines
        .slice(from)
        .find((l) => l.includes('"msg":"egress anthropic"'));
      expect(line).toBeDefined();
      expect(JSON.parse(line!)).toMatchObject({
        status: 429,
        resetsAt: new Date(reset * 1000).toISOString(),
      });
      expect(line).not.toContain('anthropic-ratelimit');
      expect(line).not.toContain(String(reset));
    });
  });

  it('reads retry-after on a 529, stores a past reset as now, and the latest call wins', async () => {
    const { run, token } = await activeRun();
    const now = deps.clock.now();
    await answer(token, 529, { 'retry-after': '120' });
    await vi.waitFor(async () =>
      expect(await resetOf(run.id)).toEqual(new Date(now.getTime() + 120_000)),
    );
    const past = Math.floor(now.getTime() / 1000) - 600;
    await answer(token, 503, {
      'anthropic-ratelimit-unified-reset': String(past),
    });
    await vi.waitFor(async () => expect(await resetOf(run.id)).toEqual(now));
    await answer(token, 429, { 'retry-after': '30' });
    await vi.waitFor(async () =>
      expect(await resetOf(run.id)).toEqual(new Date(now.getTime() + 30_000)),
    );
  });

  it('records nothing on a 200 or a 400', async () => {
    const { run, token } = await activeRun();
    await answer(token, 200, { 'retry-after': '60' });
    await answer(token, 400, {
      'anthropic-ratelimit-unified-reset': '4102444800',
    });
    // Nor does a 429 without a reset header.
    await answer(token, 429, {});
    expect(await resetOf(run.id)).toBeNull();
  });

  it('reads x-ratelimit-reset-requests on the OpenAI route', async () => {
    const { run, token } = await codexRun();
    const now = deps.clock.now();
    await answer(
      token,
      429,
      { 'x-ratelimit-reset-requests': '6m0s' },
      callModels,
    );
    await vi.waitFor(async () =>
      expect(await resetOf(run.id)).toEqual(new Date(now.getTime() + 360_000)),
    );
  });
});
