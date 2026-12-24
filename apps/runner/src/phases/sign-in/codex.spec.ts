import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  RunnerCommand,
  SignInCodeAck,
} from '@graph-execution-cloud/contracts';
import { handleCommand } from '../../commands/index.js';
import {
  FAKE_CODEX_DEVICE_URL,
  FAKE_CODEX_USER_CODE,
  fakeCodex,
  type FakeCodex,
} from '../../test/fake-codex.js';
import { tempDir, testContext } from '../../test/helpers.js';
import { runSignIn } from '../sign-in.js';
import {
  CODEX_SIGN_IN_COMMAND,
  CODEX_SIGN_IN_URL_RE,
  CODEX_USER_CODE_RE,
  CodexSignIn,
} from './codex.js';

const tmp = tempDir();
let codex: FakeCodex;

beforeEach(() => {
  codex = fakeCodex();
});
afterEach(() => codex.cleanup());
afterAll(() => tmp.cleanup());

function codexContext() {
  const t = testContext({ workdir: tmp.dir, repos: [] });
  t.ctx.config = {
    ...t.ctx.config,
    accessMode: 'subscription',
    provider: 'codex',
  };
  t.ctx.env = { ...t.ctx.env, ENGINE: 'real' };
  const acks: { id: string; result: SignInCodeAck }[] = [];
  (t.ctx.api as unknown as { ackSignIn: unknown }).ackSignIn = async (
    id: string,
    result: SignInCodeAck,
  ) => {
    acks.push({ id, result });
  };
  return { ...t, acks };
}

/** The real `node-pty`, running the fake `codex` from `PATH`. */
const flowFor = (opts: { codeTtlMs?: number } = {}) =>
  new CodexSignIn({
    cwd: tmp.dir,
    env: {
      PATH: codex.path,
      HOME: tmp.dir,
      GX_RUN_TOKEN: 'gxr_secret_token',
      OPENAI_API_KEY: 'sk-nope',
    },
    ...opts,
  });

async function until(check: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const deviceCalls = () =>
  codex.loginCalls().filter((c) => c.argv.includes('--device-auth'));

describe('CodexSignIn', () => {
  it('runs `codex login --device-auth` with BROWSER=none and reads the link and code', async () => {
    const done = join(codex.dir, 'never');
    codex.deviceAuth({ waitForFile: done });
    const flow = flowFor();
    expect(await flow.start()).toEqual({
      url: FAKE_CODEX_DEVICE_URL,
      userCode: FAKE_CODEX_USER_CODE,
    });
    flow.close();
    const [call] = deviceCalls();
    expect(call!.argv).toEqual([...CODEX_SIGN_IN_COMMAND.args]);
    expect(call!.env.BROWSER).toBe('none');
    expect(call!.env.HOME).toBe(tmp.dir);
    expect(call!.env.GX_RUN_TOKEN).toBeUndefined();
    expect(call!.env.OPENAI_API_KEY).toBeUndefined();
  });

  it('resolves ok on exit 0, and not ok on another exit', async () => {
    codex.deviceAuth({ delayMs: 50 }, { delayMs: 50, exit: 1 });
    const flow = flowFor();
    await flow.start();
    expect(await flow.wait()).toEqual({ ok: true });
    await flow.start();
    expect((await flow.wait()).ok).toBe(false);
  });

  it('gives up on a code once it expired', async () => {
    codex.deviceAuth({ waitForFile: join(codex.dir, 'never') });
    const flow = flowFor({ codeTtlMs: 100 });
    await flow.start();
    expect(await flow.wait()).toEqual({
      ok: false,
      message: 'The sign-in code expired.',
    });
  });

  it('fails to start when the CLI exits before showing a link', async () => {
    const flow = new CodexSignIn({
      cwd: tmp.dir,
      env: { PATH: '/nonexistent' },
      urlTimeoutMs: 5_000,
    });
    await expect(flow.start()).rejects.toThrow();
  });

  it('reads the code only once whitespace follows it, and never from the link', () => {
    const out =
      '1. Open this link\n   https://auth.openai.com/codex/device?x=ABCD-1234\n\n2. Enter this code\n   WXYZ-98765\n';
    const url = CODEX_SIGN_IN_URL_RE.exec(out)!;
    expect(url[1]).toBe('https://auth.openai.com/codex/device?x=ABCD-1234');
    expect(
      CODEX_USER_CODE_RE.exec(out.slice(url.index + url[0].length - 1))![1],
    ).toBe('WXYZ-98765');
    expect(CODEX_USER_CODE_RE.exec('   WXYZ-98')).toBeNull();
  });
});

describe('runSignIn with CodexSignIn', () => {
  const codeCommand = (deliveryId: string): RunnerCommand => ({
    id: `signin:${deliveryId}`,
    type: 'sign_in_code',
    payload: { code: 'a-code' },
  });

  it('emits the link and code, starts again after a failed sign-in, and emits signed_in on exit 0', async () => {
    const doneFile = join(codex.dir, 'signed-in');
    codex.deviceAuth(
      { delayMs: 50, exit: 1 },
      { userCode: 'QRST-5678', waitForFile: doneFile },
    );
    const { ctx, events, progress, acks } = codexContext();
    const done = runSignIn(ctx, flowFor(), { restartDelayMs: 10 });

    await until(() => events.length === 2);
    expect(events).toEqual([
      {
        type: 'sign_in_url',
        url: FAKE_CODEX_DEVICE_URL,
        userCode: FAKE_CODEX_USER_CODE,
      },
      {
        type: 'sign_in_url',
        url: FAKE_CODEX_DEVICE_URL,
        userCode: 'QRST-5678',
      },
    ]);
    expect(progress).toContain('Waiting for you to sign in to Codex');

    // The run takes no code.
    await handleCommand(ctx, codeCommand('d1'));
    expect(acks).toEqual([
      {
        id: 'signin:d1',
        result: { ok: false, message: "This run doesn't take a sign-in code." },
      },
    ]);

    writeFileSync(doneFile, '');
    await done;
    expect(events.map((e) => e.type)).toEqual([
      'sign_in_url',
      'sign_in_url',
      'signed_in',
    ]);
    expect(progress).toContain('Signed in to Codex');
    expect(deviceCalls()).toHaveLength(2);
  }, 30_000);
});
