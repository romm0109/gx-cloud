import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RunnerConfig } from '@graph-execution-cloud/contracts';
import { classifyAiFailure } from '../ai-unavailable.js';
import { OursError } from '../errors.js';
import { AiUnavailableError, callFakeAnthropic, callFakeLlm } from './fake-llm.js';

let server: Server;
let base: string;
let status = 200;
let body = '{"object":"list","data":[]}';
/** Answers each call in turn (then `status` and `body`). */
let answers: { status: number; body: string }[] = [];
const seen: { path: string; auth: string | undefined; key?: string | undefined }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    seen.push({
      path: req.url ?? '',
      auth: req.headers.authorization,
      ...(req.headers['x-api-key'] ? { key: req.headers['x-api-key'] as string } : {}),
    });
    const a = answers.shift() ?? { status, body };
    res.writeHead(a.status, { 'content-type': 'application/json' });
    res.end(a.body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  seen.length = 0;
  status = 200;
  body = '{"object":"list","data":[]}';
  answers = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => vi.restoreAllMocks());

const RATE_LIMIT =
  '{"type":"error","error":{"type":"rate_limit_error","message":"You have reached your usage limit."}}';

const gateway = (
  openaiBaseUrl: string | null,
  anthropicBaseUrl: string | null = null,
): RunnerConfig['gateway'] => ({
  anthropicBaseUrl,
  openaiBaseUrl,
  gitBaseUrl: `${base}/git`,
  proxyUrl: base,
});

describe('callFakeLlm', () => {
  it('calls <openaiBaseUrl>/models with the run token on a Codex API key run', async () => {
    await callFakeLlm(
      { provider: 'codex', gateway: gateway(`${base}/openai`) },
      'gxr_token',
    );
    expect(seen).toEqual([{ path: '/openai/models', auth: 'Bearer gxr_token' }]);
  });

  it('calls nothing for a Claude run or without an OpenAI base', async () => {
    await callFakeLlm({ provider: 'claude', gateway: gateway(`${base}/openai`) }, 't');
    await callFakeLlm({ provider: 'codex', gateway: gateway(null) }, 't');
    await callFakeLlm(undefined, 't');
    expect(seen).toEqual([]);
  });

  it('throws when the gateway refuses', async () => {
    status = 403;
    await expect(
      callFakeLlm({ provider: 'codex', gateway: gateway(`${base}/openai`) }, 't'),
    ).rejects.toThrow('answered 403');
  });
});

describe('callFakeLlm and callFakeAnthropic: an unavailable AI', () => {
  /** What the call threw, classified as a task failure's cause would be. */
  async function thrown(call: Promise<void>) {
    const err = await call.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AiUnavailableError);
    return { message: (err as Error).message, ai: classifyAiFailure((err as Error).message) };
  }

  it('a 429 from the OpenAI route is an AiUnavailableError with a classifiable cause', async () => {
    status = 429;
    body = '{"error":{"code":"rate_limit_exceeded","message":"Rate limit reached"}}';
    const { message, ai } = await thrown(
      callFakeLlm({ provider: 'codex', gateway: gateway(`${base}/openai`) }, 't'),
    );
    expect(message).toContain('API Error: 429');
    expect(ai).toMatchObject({ unavailable: true, status: 429 });
  });

  const keyRun = () =>
    ({
      provider: 'claude',
      accessMode: 'api_key',
      job: 'main',
      gateway: gateway(null, `${base}/anthropic`),
    }) as const;

  it('a Claude API key run calls POST <anthropicBaseUrl>/v1/messages with the run token as its key (withKey)', async () => {
    await callFakeAnthropic(keyRun(), 'gxr_token', { withKey: true });
    expect(seen).toEqual([{ path: '/anthropic/v1/messages', auth: undefined, key: 'gxr_token' }]);
    // Without `withKey` (the demo agent), an API key run calls nothing.
    await callFakeAnthropic(keyRun(), 'gxr_token');
    expect(seen).toHaveLength(1);
  });

  for (const s of [429, 529, 502, 503])
    it(`a ${s} from the Anthropic route is an AiUnavailableError holding the status and the provider's message`, async () => {
      status = s;
      body = RATE_LIMIT;
      const { message, ai } = await thrown(
        callFakeAnthropic(keyRun(), 't', { withKey: true, retries: 0 }),
      );
      expect(message).toContain(`API Error: ${s}`);
      expect(message).toContain('rate_limit_error');
      expect(ai).toMatchObject({ unavailable: true, status: s });
    });

  it('a network error is an AiUnavailableError', async () => {
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((r) => closed.close(() => r()));
    const { ai } = await thrown(
      callFakeAnthropic(
        { ...keyRun(), gateway: gateway(null, `http://127.0.0.1:${port}`) },
        't',
        { withKey: true },
      ),
    );
    expect(ai.unavailable).toBe(true);
  });

  const relayed = () =>
    ({
      provider: 'claude',
      accessMode: 'subscription',
      job: 'slice',
      gateway: gateway(null, `${base}/anthropic`),
    }) as const;

  it('through the relay, 503 relay_unavailable is retried as before; another 503 is the AI’s', async () => {
    const noTunnel = {
      status: 503,
      body: '{"error":{"code":"relay_unavailable","message":"The run’s login relay is not connected."}}',
    };
    answers = [noTunnel, noTunnel];
    await callFakeAnthropic(relayed(), 't', { retryMs: 1 });
    expect(seen).toHaveLength(3);
    expect(seen[0]!.auth).toBe('Bearer t');
    // A lasting relay outage is still ours.
    answers = [noTunnel, noTunnel];
    await expect(callFakeAnthropic(relayed(), 't', { retryMs: 1, retries: 1 })).rejects.toBeInstanceOf(
      OursError,
    );
    answers = [{ status: 503, body: '{"type":"error","error":{"type":"overloaded_error"}}' }];
    await thrown(callFakeAnthropic(relayed(), 't', { retryMs: 1 }));
  });

  it('any other refusal is still an OursError', async () => {
    status = 401;
    body = '{"type":"error","error":{"type":"authentication_error"}}';
    await expect(callFakeAnthropic(keyRun(), 't', { withKey: true })).rejects.toBeInstanceOf(OursError);
  });
});
