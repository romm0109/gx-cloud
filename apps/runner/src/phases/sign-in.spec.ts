import type {
  RunnerCommand,
  SignInCodeAck,
} from '@graph-execution-cloud/contracts';
import { handleCommand } from '../commands/index.js';
import { tempDir, testContext } from '../test/helpers.js';
import {
  createSignInFlow,
  runSignIn,
  signInPhase,
  useStoredLogin,
} from './sign-in.js';
import {
  ClaudeCodeSignIn,
  CLAUDE_SIGN_IN_COMMAND,
  type PtyProcess,
  type PtySpawnOptions,
} from './sign-in/claude-code.js';
import { CodexSignIn } from './sign-in/codex.js';
import {
  FAKE_CLAUDE_LOGIN,
  FAKE_CODEX_USER_CODE,
  FAKE_VALID_CODE,
  FakeSignIn,
} from './sign-in/fake.js';
import { agentHome, claudeCredentialsFile } from '../relay/tunnel.js';
import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runRunner } from './index.js';

const tmp = tempDir();
afterAll(() => tmp.cleanup());

function subscriptionContext() {
  const t = testContext({ workdir: tmp.dir, repos: [] });
  t.ctx.config = { ...t.ctx.config, accessMode: 'subscription' };
  const acks: { id: string; result: SignInCodeAck }[] = [];
  (t.ctx.api as unknown as { ackSignIn: unknown }).ackSignIn = async (
    id: string,
    result: SignInCodeAck,
  ) => {
    acks.push({ id, result });
  };
  return { ...t, acks };
}

const codeCommand = (deliveryId: string, code: string): RunnerCommand => ({
  id: `signin:${deliveryId}`,
  type: 'sign_in_code',
  payload: { code },
});

async function until(check: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('runSignIn with the fake flow', () => {
  it('reports the link, rejects a wrong code with a new link, then signs in with the right one', async () => {
    const { ctx, events, acks } = subscriptionContext();
    const done = runSignIn(ctx, createSignInFlow(ctx));
    await until(() => events.length === 1);
    expect(events[0]).toEqual({
      type: 'sign_in_url',
      url: 'https://claude.ai/oauth/authorize?fake=1&run=run_test',
    });

    await handleCommand(ctx, codeCommand('d1', 'wrong-code'));
    expect(acks).toEqual([
      {
        id: 'signin:d1',
        result: { ok: false, message: 'The code is invalid.' },
      },
    ]);
    await until(() => events.length === 2);
    expect(events[1]!.type).toBe('sign_in_url');

    await handleCommand(ctx, codeCommand('d2', FAKE_VALID_CODE));
    await done;
    expect(acks[1]).toEqual({ id: 'signin:d2', result: { ok: true } });
    expect(events.map((e) => e.type)).toEqual([
      'sign_in_url',
      'sign_in_url',
      'signed_in',
    ]);
    const said = JSON.stringify({ events, acks });
    expect(said).not.toContain('wrong-code');
    expect(said).not.toContain(FAKE_VALID_CODE);
  });

  it('saves the fake Claude login in Claude Code’s credentials file, and nowhere else', async () => {
    const { ctx, events, acks } = subscriptionContext();
    const done = runSignIn(ctx, createSignInFlow(ctx));
    await until(() => events.length === 1);
    await handleCommand(ctx, codeCommand('c1', FAKE_VALID_CODE));
    await done;
    const file = claudeCredentialsFile(agentHome(ctx.env));
    expect(file.startsWith(ctx.env.GX_AGENT_HOME!)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      claudeAiOauth: { accessToken: FAKE_CLAUDE_LOGIN },
    });
    expect(JSON.stringify({ events, acks })).not.toContain(FAKE_CLAUDE_LOGIN);
  });

  it('uses the stored Claude login (GX_CLAUDE_OAUTH_TOKEN): writes it where Claude Code keeps its login, reports no link', async () => {
    const { ctx, events } = subscriptionContext();
    ctx.env = { ...ctx.env, GX_CLAUDE_OAUTH_TOKEN: 'sk-ant-oat01-stored' };
    await signInPhase(ctx);
    expect(events.filter((e) => e.type === 'sign_in_url')).toEqual([]);
    const file = claudeCredentialsFile(agentHome(ctx.env));
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved.claudeAiOauth.accessToken).toBe('sk-ant-oat01-stored');
    expect(saved.claudeAiOauth.expiresAt).toBeGreaterThan(Date.now());
    expect(JSON.stringify(events)).not.toContain('sk-ant-oat01-stored');
  });

  it('ignores a stored login in API key mode', async () => {
    const { ctx } = subscriptionContext();
    ctx.config = { ...ctx.config, accessMode: 'api_key' };
    ctx.env = { ...ctx.env, GX_CLAUDE_OAUTH_TOKEN: 'sk-ant-oat01-stored' };
    expect(await useStoredLogin(ctx)).toBe(false);
  });

  it('skips the sign-in when the run was cancelled before this sandbox took over', async () => {
    const { ctx, events } = subscriptionContext();
    ctx.config = { ...ctx.config, cancelRequested: true };
    await signInPhase(ctx);
    expect(events).toEqual([]);
  });

  it('uses a code delivered twice only once', async () => {
    const { ctx, events, acks } = subscriptionContext();
    let submits = 0;
    const flow = new FakeSignIn('run_test');
    const counting = {
      start: () => flow.start(),
      submit: (c: string) => (submits++, flow.submit!(c)),
    };
    const done = runSignIn(ctx, counting);
    await until(() => events.length === 1);
    await handleCommand(ctx, codeCommand('d1', 'nope'));
    await handleCommand(ctx, codeCommand('d1', 'nope'));
    await handleCommand(ctx, codeCommand('d2', FAKE_VALID_CODE));
    await done;
    expect(submits).toBe(2);
    expect(acks.map((a) => a.id)).toEqual(['signin:d1', 'signin:d2']);
  });

  it('does nothing for an API key run, and rejects a code nobody waits for', async () => {
    const { ctx, events, acks } = subscriptionContext();
    ctx.config = { ...ctx.config, accessMode: 'api_key' };
    await runSignIn(ctx, createSignInFlow(ctx));
    expect(events).toEqual([]);
    await handleCommand(ctx, codeCommand('d9', FAKE_VALID_CODE));
    expect(acks).toEqual([
      {
        id: 'signin:d9',
        result: {
          ok: false,
          message: "This run isn't waiting for a sign-in code.",
        },
      },
    ]);
  });

  it('never puts the code in the ack message, even when the flow echoes it', async () => {
    const { ctx, events, acks } = subscriptionContext();
    const flow = {
      start: async () => ({ url: 'https://claude.ai/oauth/authorize?x=1' }),
      submit: async (code: string) =>
        code === 'good'
          ? ({ ok: true } as const)
          : ({ ok: false, message: `bad code ${code}` } as const),
    };
    const done = runSignIn(ctx, flow);
    await until(() => events.length === 1);
    await handleCommand(ctx, codeCommand('d1', 'secret-code-123'));
    expect(acks[0]!.result.message).not.toContain('secret-code-123');
    await handleCommand(ctx, codeCommand('d2', 'good'));
    await done;
  });
});

describe('createSignInFlow', () => {
  it('chooses the sign-in by provider with ENGINE=real', () => {
    const { ctx } = subscriptionContext();
    ctx.env = { ...ctx.env, ENGINE: 'real' };
    expect(createSignInFlow(ctx)).toBeInstanceOf(ClaudeCodeSignIn);
    ctx.config = { ...ctx.config, provider: 'codex' };
    expect(createSignInFlow(ctx)).toBeInstanceOf(CodexSignIn);
  });

  it('uses the fake for either provider with ENGINE=fake: a code sign-in for Claude, a device sign-in for Codex', async () => {
    const { ctx } = subscriptionContext();
    const claude = createSignInFlow(ctx);
    expect(claude).toBeInstanceOf(FakeSignIn);
    expect(claude.submit).toBeDefined();
    expect(claude.wait).toBeUndefined();
    ctx.config = { ...ctx.config, provider: 'codex' };
    const codex = createSignInFlow(ctx);
    expect(codex).toBeInstanceOf(FakeSignIn);
    expect(codex.submit).toBeUndefined();
    expect(codex.wait).toBeDefined();
    expect(await codex.start()).toEqual({
      url: 'https://auth.openai.com/codex/device?fake=1&run=run_test',
      userCode: FAKE_CODEX_USER_CODE,
    });
  });
});

describe('runSignIn with the fake Codex flow', () => {
  it('reports the link and code, refuses a code, and signs in once the done file exists', async () => {
    const { ctx, events, acks, progress } = subscriptionContext();
    const dir = join(tmp.dir, 'fake-sign-in');
    mkdirSync(dir, { recursive: true });
    ctx.config = { ...ctx.config, provider: 'codex' };
    ctx.env = { ...ctx.env, FAKE_SIGN_IN_DIR: dir };
    const done = runSignIn(ctx, createSignInFlow(ctx));
    await until(() => events.length === 1);
    expect(events[0]).toEqual({
      type: 'sign_in_url',
      url: 'https://auth.openai.com/codex/device?fake=1&run=run_test',
      userCode: 'ABCD-1234',
    });
    expect(progress).toContain('Waiting for you to sign in to Codex');

    await handleCommand(ctx, codeCommand('d1', 'some-code'));
    expect(acks).toEqual([
      {
        id: 'signin:d1',
        result: { ok: false, message: "This run doesn't take a sign-in code." },
      },
    ]);

    writeFileSync(join(dir, 'run_test.done'), '');
    await done;
    expect(events.map((e) => e.type)).toEqual(['sign_in_url', 'signed_in']);
    expect(progress).toContain('Signed in to Codex');
    expect(progress.join(' ')).not.toContain('Claude');
  });
});

/** A stand-in for `node-pty`: `script` answers each write. An `onStart` array arrives as separate chunks. */
function stubPty(script: {
  onStart: string | string[];
  onWrite: (data: string) => { out: string; exit?: number };
}) {
  const spawned: {
    file: string;
    args: string[];
    opts: PtySpawnOptions;
    writes: string[];
  }[] = [];
  const spawn = (
    file: string,
    args: string[],
    opts: PtySpawnOptions,
  ): PtyProcess => {
    let onData: (d: string) => void = () => {};
    let onExit: (e: { exitCode: number }) => void = () => {};
    const rec = { file, args, opts, writes: [] as string[] };
    spawned.push(rec);
    [script.onStart]
      .flat()
      .forEach((chunk, i) => setTimeout(() => onData(chunk), 1 + i * 5));
    return {
      onData: (cb) => void (onData = cb),
      onExit: (cb) => void (onExit = cb),
      write(data) {
        rec.writes.push(data);
        const r = script.onWrite(data);
        setTimeout(() => {
          onData(r.out);
          if (r.exit !== undefined) onExit({ exitCode: r.exit });
        }, 1);
      },
      kill() {},
    };
  };
  return { spawn, spawned };
}

const CLI_INTRO =
  "\u001b[1mBrowser didn't open? Use the url below to sign in:\u001b[0m\r\n\r\n" +
  '\u001b[36mhttps://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz\u001b[39m\r\n\r\nPaste code here if prompted > ';

describe('ClaudeCodeSignIn', () => {
  it('waits for the whole link when the output arrives in chunks', async () => {
    const link =
      'https://claude.com/cai/oauth/authorize?code=true&client_id=abc&code_challenge_method=S256&state=xyz';
    const cut =
      link.indexOf('code_challenge_met') + 'code_challenge_met'.length;
    const pty = stubPty({
      onStart: [
        `If the browser didn't open, visit: ${link.slice(0, cut)}`,
        `${link.slice(cut)}\r\nPaste code here if prompted > `,
      ],
      onWrite: () => ({ out: '', exit: 0 }),
    });
    const flow = new ClaudeCodeSignIn({ spawn: pty.spawn, cwd: tmp.dir });
    expect(await flow.start()).toEqual({ url: link });
    flow.close();
  });

  it('reads the claude.com link that newer Claude Code versions print', async () => {
    const link =
      'https://claude.com/cai/oauth/authorize?code=true&client_id=abc&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=xyz';
    const pty = stubPty({
      onStart: `Opening browser to sign in…\r\nIf the browser didn't open, visit: ${link}\r\nPaste code here if prompted > `,
      onWrite: () => ({ out: '', exit: 0 }),
    });
    const flow = new ClaudeCodeSignIn({ spawn: pty.spawn, cwd: tmp.dir });
    expect(await flow.start()).toEqual({ url: link });
    flow.close();
  });

  it('runs the sign-in command, reads the link and signs in', async () => {
    const pty = stubPty({
      onStart: CLI_INTRO,
      onWrite: () => ({ out: '\r\nLogin successful.\r\n', exit: 0 }),
    });
    const flow = new ClaudeCodeSignIn({
      spawn: pty.spawn,
      cwd: tmp.dir,
      agentUser: { uid: 1001, gid: 1001, home: '/home/agent' },
      env: {
        PATH: '/usr/bin',
        HTTPS_PROXY: 'http://gx:t@proxy:3128',
        GX_RUN_TOKEN: 'gxr_secret',
      },
    });
    expect(await flow.start()).toEqual({
      url: 'https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz',
    });
    const s = pty.spawned[0]!;
    expect([s.file, ...s.args]).toEqual([
      CLAUDE_SIGN_IN_COMMAND.file,
      ...CLAUDE_SIGN_IN_COMMAND.args,
    ]);
    expect(s.opts).toMatchObject({ uid: 1001, gid: 1001, cwd: tmp.dir });
    expect(s.opts.env).toMatchObject({
      HOME: '/home/agent',
      HTTPS_PROXY: 'http://gx:t@proxy:3128',
    });
    expect(s.opts.env.GX_RUN_TOKEN).toBeUndefined();

    expect(await flow.submit('the-code#state')).toEqual({ ok: true });
    expect(s.writes).toEqual(['the-code#state\r']);
  });

  it('reports a rejected code without the code', async () => {
    const pty = stubPty({
      onStart: CLI_INTRO,
      onWrite: (d) => ({
        out: `${d}\r\nOAuth error: Invalid code\r\n`,
        exit: 1,
      }),
    });
    const flow = new ClaudeCodeSignIn({ spawn: pty.spawn, cwd: tmp.dir });
    await flow.start();
    const r = await flow.submit('bad-code-77');
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('bad-code-77');
  });

  it('fails when the CLI shows no link in time', async () => {
    const pty = stubPty({ onStart: 'starting…', onWrite: () => ({ out: '' }) });
    const flow = new ClaudeCodeSignIn({
      spawn: pty.spawn,
      cwd: tmp.dir,
      urlTimeoutMs: 30,
    });
    await expect(flow.start()).rejects.toThrow(/didn't show a link/);
  });
});

describe('runRunner: signing in before restoring a checkpoint (run-retry PRD §7.11)', () => {
  const exec = promisify(execFile);

  /** A checkpoint (`state.json` in phase `running`) as a file. */
  async function checkpoint(): Promise<string> {
    const src = join(tmp.dir, `src-${Math.random()}`);
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, 'state.json'),
      JSON.stringify({
        version: 1,
        phase: 'running',
        tasks: [],
        notDone: [],
        setups: [],
        escalationQuestions: [],
        waitingOn: [],
      }),
    );
    const file = join(tmp.dir, `cp-${Math.random()}.tar.gz`);
    await exec('tar', ['-czf', file, '-C', src, '.']);
    return file;
  }

  function restoringContext() {
    const workdir = join(tmp.dir, `work-${Math.random()}`);
    mkdirSync(workdir, { recursive: true });
    const t = subscriptionContext();
    t.ctx.workdir = workdir;
    t.ctx.config = {
      ...t.ctx.config,
      restore: { checkpointUrl: 'http://store/cp', mergedEngineTaskIds: [] },
    };
    // A download that takes as long as the test says (5 s in production terms).
    let finish!: () => void;
    const downloaded = new Promise<void>((r) => (finish = r));
    let downloadDone = false;
    const urls: string[] = [];
    t.ctx.api.downloadToFile = async (url, file, opts) => {
      urls.push(url);
      opts?.onResponse?.(5 * 1024 ** 2);
      await downloaded;
      copyFileSync(source!, file);
      downloadDone = true;
      return { bytes: 5 * 1024 ** 2 };
    };
    let source: string | null = null;
    return {
      ...t,
      urls,
      setSource: (s: string) => (source = s),
      finishDownload: () => finish(),
      downloadDone: () => downloadDone,
    };
  }

  it('sends the sign-in link before the checkpoint download ends (restore), then runs the other phases once', async () => {
    const t = restoringContext();
    t.setSource(await checkpoint());
    const ran: string[] = [];
    let loopStarted = false;
    let signIns = 0;
    const countingSignIn = async (ctx: typeof t.ctx) => {
      signIns++;
      await signInPhase(ctx);
    };
    const done = runRunner(t.ctx, {
      startCommandLoop: () => {
        loopStarted = true;
      },
      signIn: countingSignIn,
      phases: [
        countingSignIn,
        async () => {
          ran.push('next');
        },
      ],
    });
    // The download starts after a real mkdtemp, so the link can come first: wait for both.
    await until(
      () => t.events.some((e) => e.type === 'sign_in_url') && t.urls.length > 0,
    );
    expect(loopStarted).toBe(true);
    expect(t.downloadDone()).toBe(false);
    expect(t.urls).toEqual(['http://store/cp']);
    expect(t.progress).toContain('Restoring the saved work (5 MB)');

    await handleCommand(t.ctx, codeCommand('d1', FAKE_VALID_CODE));
    await until(() => t.events.some((e) => e.type === 'signed_in'));
    // Signed in, the restore isn't done: the next phase waits.
    await new Promise((r) => setTimeout(r, 20));
    expect(ran).toEqual([]);

    t.finishDownload();
    await done;
    expect(ran).toEqual(['next']);
    expect(signIns).toBe(1);
    // A recovery resumes at the saved phase.
    expect(t.ctx.state.phase).toBe('running');
    expect(t.progress).toContain('Restored the saved work');
  });

  it('ends with "Restoring the saved work timed out" while the user is still signing in', async () => {
    const t = restoringContext();
    t.ctx.env = { ...t.ctx.env, GX_CHECKPOINT_RESTORE_TIMEOUT_MS: 1000 };
    const ran: string[] = [];
    const done = runRunner(t.ctx, {
      startCommandLoop: () => {},
      phases: [
        signInPhase,
        async () => {
          ran.push('next');
        },
      ],
    });
    await until(() => t.events.some((e) => e.type === 'sign_in_url'));
    await expect(done).rejects.toThrow('Restoring the saved work timed out');
    expect(ran).toEqual([]);
    expect(t.events.some((e) => e.type === 'signed_in')).toBe(false);
  });

  it('keeps the usual order without a checkpoint to restore', async () => {
    const t = subscriptionContext();
    t.ctx.config = { ...t.ctx.config, accessMode: 'api_key' };
    const order: string[] = [];
    await runRunner(t.ctx, {
      startCommandLoop: () => order.push('loop'),
      phases: [
        async () => {
          order.push('a');
        },
        async () => {
          order.push('b');
        },
      ],
    });
    expect(order).toEqual(['loop', 'a', 'b']);
  });

  it('skips the sign-in of a cancelled run, and still restores', async () => {
    const t = restoringContext();
    t.setSource(await checkpoint());
    t.ctx.config = { ...t.ctx.config, cancelRequested: true };
    t.finishDownload();
    await runRunner(t.ctx, { startCommandLoop: () => {}, phases: [signInPhase] });
    expect(t.events.filter((e) => e.type === 'sign_in_url')).toEqual([]);
    expect(t.ctx.state.stopped).toBe(true);
    expect(t.ctx.state.stopReason).toBe('user_cancelled');
    expect(t.ctx.state.phase).toBe('running');
  });
});
