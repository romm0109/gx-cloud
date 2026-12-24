import { existsSync } from 'node:fs';
import { z } from 'zod';
import { classifyAiFailure } from '../ai-unavailable.js';
import { fakeCodex, type FakeCodex } from '../test/fake-codex.js';
import { AgentCliError, runAgent, runAgentJson } from './agent-cli.js';
import { CODEX_BYPASS_FLAG, codexApiKeyLogin, runCodex } from './codex-cli.js';

let codex: FakeCodex;
const base = () => ({
  cwd: codex.dir,
  timeoutMs: 10_000,
  allowTools: true,
  env: { PATH: codex.path, HOME: codex.dir },
});

beforeEach(() => {
  codex = fakeCodex();
});
afterEach(() => codex.cleanup());

describe('runCodex', () => {
  it('reports the turn’s token usage, uncached input apart, with the model it was given', async () => {
    codex.reply({
      text: 'ok',
      stdout:
        '{"type":"turn.completed","usage":{"input_tokens":500,"cached_input_tokens":300,"output_tokens":40}}\n',
    });
    const usages: unknown[] = [];
    await runCodex({
      ...base(),
      prompt: 'p',
      model: 'gpt-5.5',
      onUsage: (u) => usages.push(u),
    });
    // The fake prints its own `turn.completed` (1 in, 1 out) after ours: one call, both turns.
    expect(usages).toEqual([
      expect.objectContaining({
        inputTokens: 201,
        cacheReadTokens: 300,
        outputTokens: 41,
        model: 'gpt-5.5',
        isError: false,
      }),
    ]);
  });

  it('runs codex exec with the prompt on stdin and returns the last message file’s text', async () => {
    codex.reply('hello from codex');
    await expect(
      runCodex({ ...base(), prompt: 'Say hello', model: 'gpt-5.5' }),
    ).resolves.toBe('hello from codex');
    const [call] = codex.calls();
    const argv = call!.argv;
    expect(argv.slice(0, 2)).toEqual(['exec', '--json']);
    expect(argv).toContain(CODEX_BYPASS_FLAG);
    expect(argv).not.toContain('--sandbox');
    expect(argv[argv.indexOf('--model') + 1]).toBe('gpt-5.5');
    const file = argv[argv.indexOf('--output-last-message') + 1]!;
    expect(file).toMatch(/last-message\.txt$/);
    expect(argv.at(-1)).toBe('-');
    expect(call!.stdin).toBe('Say hello');
    expect(call!.cwd).toBe(codex.dir);
    // The temporary folder is gone afterwards.
    expect(existsSync(file)).toBe(false);
  });

  it('uses the read-only sandbox instead of the bypass flag without tools', async () => {
    codex.reply('ok');
    await runCodex({ ...base(), prompt: 'p', allowTools: false });
    const argv = codex.calls()[0]!.argv;
    expect(argv).not.toContain(CODEX_BYPASS_FLAG);
    expect(argv[argv.indexOf('--sandbox') + 1]).toBe('read-only');
    expect(argv).not.toContain('--model');
  });

  it('read-only uses the read-only sandbox, never the bypass flag', async () => {
    codex.reply('ok');
    await runCodex({ ...base(), prompt: 'p', tools: 'read-only' });
    const argv = codex.calls()[0]!.argv;
    expect(argv).not.toContain(CODEX_BYPASS_FLAG);
    expect(argv[argv.indexOf('--sandbox') + 1]).toBe('read-only');
  });

  it('sends a long prompt through stdin', async () => {
    codex.reply('ok');
    const prompt = 'x'.repeat(200 * 1024);
    await runCodex({ ...base(), prompt });
    expect(codex.calls()[0]!.stdin).toBe(prompt);
  });

  it('inherits only Codex’s, the proxy’s and the home variables: no ANTHROPIC_* and no test secret', async () => {
    codex.reply('ok');
    await runCodex({
      ...base(),
      prompt: 'p',
      env: {
        PATH: codex.path,
        HOME: '/home/user',
        OPENAI_BASE_URL: 'https://egress/openai',
        OPENAI_API_KEY: 'run-token',
        ANTHROPIC_BASE_URL: 'https://egress/anthropic',
        ANTHROPIC_API_KEY: 'other',
        HTTPS_PROXY: 'http://proxy',
        GX_RUN_TOKEN: 'tok',
        STRIPE_KEY: 'sk_live',
      },
      home: codex.dir,
      extraEnv: {
        ANTHROPIC_API_KEY: 'from-secrets',
        OPENAI_API_KEY: 'from-secrets',
        DATABASE_URL: 'postgres://x',
      },
    });
    const env = codex.calls()[0]!.env;
    expect(Object.keys(env).filter((k) => k.startsWith('ANTHROPIC_'))).toEqual(
      [],
    );
    expect(env).toMatchObject({
      PATH: codex.path,
      HOME: codex.dir,
      OPENAI_BASE_URL: 'https://egress/openai',
      OPENAI_API_KEY: 'run-token',
      HTTPS_PROXY: 'http://proxy',
      DATABASE_URL: 'postgres://x',
    });
    expect(env.GX_RUN_TOKEN).toBeUndefined();
    expect(env.STRIPE_KEY).toBeUndefined();
  });

  it('rejects an empty or missing last message', async () => {
    codex.reply({ text: '  \n', exit: 0 }, { exit: 0 });
    await expect(runCodex({ ...base(), prompt: 'p' })).rejects.toThrow(
      AgentCliError,
    );
    await expect(runCodex({ ...base(), prompt: 'p' })).rejects.toThrow(
      /without writing its last message/,
    );
  });

  it('rejects a non-zero exit, with the secrets hidden', async () => {
    codex.reply({ exit: 3, stderr: 'bad key sk_live_123' });
    const err = await runCodex({
      ...base(),
      prompt: 'p',
      secrets: ['sk_live_123'],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentCliError);
    expect(String(err)).toMatch(/codex failed \(exit 3\)/);
    expect(String(err)).not.toContain('sk_live_123');
  });

  it('a failure keeps both its stderr and its last error event whole, so a usage limit and its reset can be read', async () => {
    const event =
      '{"type":"error","error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_in_seconds":5400}}';
    codex.reply({
      exit: 1,
      stderr: 'Reading prompt from stdin...',
      stdout: `{"type":"thread.started"}\n${event}\n`,
    });
    const err = await runCodex({ ...base(), prompt: 'p' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentCliError);
    expect(String(err)).toContain('Reading prompt from stdin...');
    expect(String(err)).toContain(event);
    const ai = classifyAiFailure(String(err), new Date('2026-12-02T10:00:00Z'));
    expect(ai).toEqual({ unavailable: true, resetsAt: new Date('2026-12-02T11:30:00Z') });
  });

  it('rejects on a timeout', async () => {
    codex.reply({ hang: true });
    await expect(
      runCodex({ ...base(), prompt: 'p', timeoutMs: 300 }),
    ).rejects.toThrow(/codex timed out/);
  });

  it('rejects when aborted, before or while it runs', async () => {
    const before = new AbortController();
    before.abort();
    await expect(
      runCodex({ ...base(), prompt: 'p', signal: before.signal }),
    ).rejects.toBeInstanceOf(AgentCliError);

    codex.reply({ hang: true });
    const during = new AbortController();
    const run = runCodex({
      ...base(),
      prompt: 'p',
      signal: during.signal,
      processGroup: true,
    });
    setTimeout(() => during.abort(), 300);
    await expect(run).rejects.toThrow(/codex was stopped/);
  });
});

describe('runAgent and runAgentJson with provider codex', () => {
  it('dispatch to codex and parse the JSON reply', async () => {
    codex.reply('plain', 'not json', '```json\n{"n": 2}\n```');
    await expect(
      runAgent({ ...base(), provider: 'codex', prompt: 'p' }),
    ).resolves.toBe('plain');
    await expect(
      runAgentJson(z.object({ n: z.number() }), {
        ...base(),
        provider: 'codex',
        prompt: 'Give n',
        agent: 'test',
      }),
    ).resolves.toEqual({ n: 2 });
    const calls = codex.execCalls();
    expect(calls).toHaveLength(3);
    expect(calls[2]!.stdin).toMatch(
      /^Give n\n\n---\nYour previous reply was rejected/,
    );
  });
});

describe('codexApiKeyLogin', () => {
  const env = () => ({
    PATH: codex.path,
    OPENAI_BASE_URL: 'https://egress/openai',
    OPENAI_API_KEY: 'gxr_run_token',
    ANTHROPIC_API_KEY: 'nope',
  });

  it('pipes the key into codex login --with-api-key with Codex’s env', async () => {
    await codexApiKeyLogin({ env: env(), home: codex.dir, cwd: codex.dir });
    const [call] = codex.loginCalls();
    expect(call!.argv).toEqual(['login', '--with-api-key']);
    expect(call!.stdin.trim()).toBe('gxr_run_token');
    expect(call!.env).toMatchObject({
      HOME: codex.dir,
      OPENAI_BASE_URL: 'https://egress/openai',
      OPENAI_API_KEY: 'gxr_run_token',
    });
    expect(call!.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('fails with an AgentCliError naming Codex, without the key', async () => {
    codex.login({ exit: 1, stderr: 'invalid key gxr_run_token' });
    const err = await codexApiKeyLogin({ env: env(), cwd: codex.dir }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AgentCliError);
    expect(String(err)).toMatch(/Codex couldn’t sign in/);
    expect(String(err)).not.toContain('gxr_run_token');
    await expect(
      codexApiKeyLogin({ env: { PATH: codex.path }, cwd: codex.dir }),
    ).rejects.toThrow(/OPENAI_API_KEY isn’t set/);
  });
});

describe('fake codex device sign-in', () => {
  it('prints the device link and a user code, then exits as scripted', async () => {
    const { execFile } = await import('node:child_process');
    const run = (): Promise<{ code: number; out: string }> =>
      new Promise((resolve) => {
        execFile(
          'codex',
          ['login', '--device-auth'],
          { env: { PATH: codex.path } },
          (err, stdout) =>
            resolve({
              code: err ? Number((err as { code?: number }).code) : 0,
              out: stdout,
            }),
        );
      });
    codex.deviceAuth({ exit: 0 }, { exit: 1 });
    const ok = await run();
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('https://auth.openai.com/codex/device');
    expect(ok.out).toMatch(/\bABCD-1234\b/);
    expect((await run()).code).toBe(1);
  });
});
