import { z } from 'zod';
import { fakeClaude } from '../test/fake-claude.js';

const claude = vi.hoisted(() => ({
  fake: null as ReturnType<
    typeof import('../test/fake-claude.js').fakeClaude
  > | null,
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: (...a: Parameters<ReturnType<typeof fakeClaude>['spawn']>) =>
    claude.fake!.spawn(...a),
}));

import { AgentCliError, extractJson, runAgentJson } from './agent-cli.js';
import { cliEnv, CODEX_ENV } from './cli-process.js';
import {
  MAX_PROMPT_ARG_BYTES,
  runClaude,
  SKIP_PERMISSIONS_FLAG,
  READ_ONLY_TOOLS,
  EMPTY_MCP_CONFIG,
} from './claude-cli.js';

const NO_MCP = ['--strict-mcp-config', '--mcp-config', EMPTY_MCP_CONFIG];
const base = { cwd: '/work', timeoutMs: 5000, allowTools: false };

beforeEach(() => {
  claude.fake = fakeClaude();
});

describe('runClaude', () => {
  it('runs with no MCP servers: a strict, empty MCP config', async () => {
    claude.fake!.replies.push('ok');
    await runClaude({ ...base, prompt: 'p', allowTools: true });
    const args = claude.fake!.calls[0]!.args;
    expect(args).toContain('--strict-mcp-config');
    expect(JSON.parse(args[args.indexOf('--mcp-config') + 1]!)).toEqual({
      mcpServers: {},
    });
  });

  it('runs claude headless with JSON output and returns the final text', async () => {
    claude.fake!.replies.push('hello');
    await expect(runClaude({ ...base, prompt: 'Say hello' })).resolves.toBe(
      'hello',
    );
    const [call] = claude.fake!.calls;
    expect(call!.file).toBe('claude');
    expect(call!.args).toEqual([
      '-p',
      'Say hello',
      '--output-format',
      'json',
      ...NO_MCP,
    ]);
    expect(call!.opts.cwd).toBe('/work');
  });

  it('adds the model, and the permission flag when tools are allowed', async () => {
    claude.fake!.replies.push('ok');
    await runClaude({
      ...base,
      prompt: 'p',
      model: 'claude-opus-5-5',
      allowTools: true,
    });
    expect(claude.fake!.calls[0]!.args).toEqual([
      '-p',
      'p',
      '--output-format',
      'json',
      '--model',
      'claude-opus-5-5',
      ...NO_MCP,
      SKIP_PERMISSIONS_FLAG,
    ]);
  });

  it('read-only passes allow and deny lists, never the skip flag', async () => {
    for (const prompt of ['p', 'x'.repeat(65 * 1024)]) {
      claude.fake!.replies.push('ok');
      await runClaude({ ...base, prompt, tools: 'read-only' });
      const args = claude.fake!.calls.at(-1)!.args;
      expect(args).not.toContain(SKIP_PERMISSIONS_FLAG);
      expect(args.indexOf('-p')).toBeLessThan(args.indexOf('--allowedTools'));
      expect(args[args.indexOf('--allowedTools') + 1]).toBe(
        READ_ONLY_TOOLS.join(','),
      );
      const denied = args[args.indexOf('--disallowedTools') + 1]!.split(',');
      for (const t of [
        'Edit',
        'Write',
        'NotebookEdit',
        'Bash',
        'WebFetch',
        'WebSearch',
      ])
        expect(denied).toContain(t);
    }
  });

  it('allowTools false passes no tool flags', async () => {
    claude.fake!.replies.push('ok');
    await runClaude({ ...base, prompt: 'p' });
    const args = claude.fake!.calls[0]!.args;
    expect(args).not.toContain(SKIP_PERMISSIONS_FLAG);
    expect(args).not.toContain('--allowedTools');
  });

  it('inherits only the gateway, proxy and home variables, never test secrets', async () => {
    claude.fake!.replies.push('ok');
    await runClaude({
      ...base,
      prompt: 'p',
      env: {
        PATH: '/bin',
        HOME: '/home/user',
        ANTHROPIC_BASE_URL: 'https://egress/anthropic',
        HTTPS_PROXY: 'http://proxy',
        STRIPE_KEY: 'sk_live',
        GX_RUN_TOKEN: 'tok',
      },
      home: '/home/agent',
    });
    expect(claude.fake!.calls[0]!.opts.env).toEqual({
      PATH: '/bin',
      HOME: '/home/agent',
      ANTHROPIC_BASE_URL: 'https://egress/anthropic',
      HTTPS_PROXY: 'http://proxy',
    });
  });

  it('passes the relay’s run token (a subscription run’s slice and demo sandboxes), and Codex never sees it', async () => {
    claude.fake!.replies.push('ok');
    const env = {
      PATH: '/bin',
      ANTHROPIC_BASE_URL: 'http://egress/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'gxr_slice_tok',
    };
    await runClaude({ ...base, prompt: 'p', env });
    expect(claude.fake!.calls[0]!.opts.env).toEqual(env);
    expect(cliEnv(CODEX_ENV, 'ANTHROPIC_', { env })).toEqual({ PATH: '/bin' });
  });

  it('passes no OPENAI_* variable, not even from extraEnv, and inherited ones win over extraEnv', async () => {
    claude.fake!.replies.push('ok');
    await runClaude({
      ...base,
      prompt: 'p',
      env: {
        PATH: '/bin',
        ANTHROPIC_API_KEY: 'run-token',
        OPENAI_BASE_URL: 'https://egress/openai',
        OPENAI_API_KEY: 'other',
      },
      extraEnv: {
        OPENAI_API_KEY: 'from-secrets',
        OPENAI_ORG: 'org',
        ANTHROPIC_API_KEY: 'from-secrets',
        DATABASE_URL: 'postgres://x',
      },
    });
    expect(claude.fake!.calls[0]!.opts.env).toEqual({
      PATH: '/bin',
      ANTHROPIC_API_KEY: 'run-token',
      DATABASE_URL: 'postgres://x',
    });
  });

  it('rejects with AgentCliError', async () => {
    claude.fake!.replies.push({ raw: '', code: 1, stderr: 'boom' });
    await expect(runClaude({ ...base, prompt: 'p' })).rejects.toBeInstanceOf(
      AgentCliError,
    );
  });

  it('sends a long prompt through stdin instead of an argument', async () => {
    claude.fake!.replies.push('ok');
    const prompt = 'x'.repeat(MAX_PROMPT_ARG_BYTES + 1);
    await runClaude({ ...base, prompt });
    expect(claude.fake!.calls[0]!.args).toEqual([
      '-p',
      '--output-format',
      'json',
      ...NO_MCP,
    ]);
    expect(claude.fake!.calls[0]!.stdin).toBe(prompt);
  });

  it('reports an error result and output that isn’t JSON, with secrets hidden', async () => {
    claude.fake!.replies.push({
      raw: JSON.stringify({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: 'bad key sk_live_123',
      }),
      code: 1,
    });
    await expect(
      runClaude({ ...base, prompt: 'p', secrets: ['sk_live_123'] }),
    ).rejects.toThrow(/claude failed.*bad key \[redacted\]|claude failed/);
    claude.fake!.replies.push({
      raw: 'not json',
      code: 2,
      stderr: 'crashed with sk_live_123',
    });
    const err = await runClaude({
      ...base,
      prompt: 'p',
      secrets: ['sk_live_123'],
    }).catch((e: Error) => e);
    expect(String(err)).toMatch(/without a JSON result/);
    expect(String(err)).not.toContain('sk_live_123');
  });

  it('kills the process on timeout', async () => {
    claude.fake!.replies.push({ hang: true });
    await expect(
      runClaude({ ...base, prompt: 'p', timeoutMs: 20 }),
    ).rejects.toThrow(/timed out/);
    expect(claude.fake!.calls[0]!.killed).toBe('SIGKILL');
  });
});

describe('runAgentJson', () => {
  const schema = z.object({ n: z.number() });

  it('parses the reply, fenced or bare', async () => {
    claude.fake!.replies.push('Here it is:\n```json\n{"n": 3}\n```');
    await expect(
      runAgentJson(schema, {
        ...base,
        provider: 'claude',
        prompt: 'p',
        agent: 'test',
      }),
    ).resolves.toEqual({ n: 3 });
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('text {"a":2} more')).toEqual({ a: 2 });
  });

  it('retries once with the problem appended, then fails', async () => {
    claude.fake!.replies.push('not json', '{"n": "three"}');
    await expect(
      runAgentJson(schema, {
        ...base,
        provider: 'claude',
        prompt: 'Give n',
        agent: 'test',
      }),
    ).rejects.toThrow(/invalid twice/);
    expect(claude.fake!.calls).toHaveLength(2);
    expect(claude.fake!.calls[1]!.args[1]).toMatch(
      /^Give n\n\n---\nYour previous reply was rejected: The reply isn't JSON/,
    );
  });

  it('succeeds on the retry', async () => {
    claude.fake!.replies.push('{"n": "x"}', '{"n": 1}');
    await expect(
      runAgentJson(schema, {
        ...base,
        provider: 'claude',
        prompt: 'p',
        agent: 'test',
      }),
    ).resolves.toEqual({ n: 1 });
    expect(claude.fake!.calls[1]!.args[1]).toContain('n: ');
  });

  it('treats a failed check like an invalid reply', async () => {
    claude.fake!.replies.push('{"n": 5}', '{"n": 1}');
    const check = (v: { n: number }) =>
      v.n > 3 ? 'n must be at most 3' : null;
    await expect(
      runAgentJson(schema, {
        ...base,
        provider: 'claude',
        prompt: 'p',
        agent: 'test',
        check,
      }),
    ).resolves.toEqual({ n: 1 });
    expect(claude.fake!.calls[1]!.args[1]).toContain('n must be at most 3');
  });
});
