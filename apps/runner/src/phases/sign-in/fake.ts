import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Provider } from '@graph-execution-cloud/contracts';
import type { SignInFlow, SignInLink, SignInResult } from '../sign-in.js';

/** The code `FakeSignIn` accepts on a Claude run. */
export const FAKE_VALID_CODE = 'valid-code';

/** The Claude login a fake Claude sign-in saves; tests check it appears nowhere else (T19). */
export const FAKE_CLAUDE_LOGIN = 'fake-claude-login';

/** The user code `FakeSignIn` shows on a Codex run. */
export const FAKE_CODEX_USER_CODE = 'ABCD-1234';

/** Where a fake Codex sign-in looks for `<runId>.done` when `FAKE_SIGN_IN_DIR` is unset. */
export const DEFAULT_FAKE_SIGN_IN_DIR = join(tmpdir(), 'gx-fake-sign-in');

/** The file whose existence finishes a fake Codex sign-in. */
export const fakeSignInDoneFile = (dir: string, runId: string) =>
  join(dir, `${runId}.done`);

export interface FakeSignInOptions {
  provider?: Provider;
  /** `FAKE_SIGN_IN_DIR`: a Codex sign-in finishes once `<dir>/<runId>.done` exists. */
  doneDir?: string;
  pollMs?: number;
  /**
   * Claude: where a valid code saves the login, as Claude Code does (`<home>/.claude/.credentials.json`).
   * Nothing is saved without it.
   */
  credentialsFile?: string;
}

/**
 * The sign-in for `ENGINE=fake`.
 * - Claude: a fixed link, and only `valid-code` is accepted; it saves the login `fake-claude-login`
 *   in Claude Code's credentials file (`credentialsFile`).
 * - Codex: a fixed device link and the code `ABCD-1234`; it signs in once the tester creates
 *   `<FAKE_SIGN_IN_DIR>/<runId>.done` (polled every 500 ms), and takes no code.
 */
export class FakeSignIn implements SignInFlow {
  private readonly provider: Provider;
  private timer: NodeJS.Timeout | null = null;
  /** Set on a Codex run only: a device flow is one that waits instead of taking a code. */
  readonly wait?: () => Promise<SignInResult>;
  readonly submit?: (code: string) => Promise<SignInResult>;

  constructor(
    private readonly runId: string,
    private readonly opts: FakeSignInOptions = {},
  ) {
    this.provider = opts.provider ?? 'claude';
    if (this.provider === 'codex') this.wait = () => this.waitForDoneFile();
    else this.submit = (code) => this.submitCode(code);
  }

  async start(): Promise<SignInLink> {
    const run = encodeURIComponent(this.runId);
    if (this.provider === 'codex')
      return {
        url: `https://auth.openai.com/codex/device?fake=1&run=${run}`,
        userCode: FAKE_CODEX_USER_CODE,
      };
    return { url: `https://claude.ai/oauth/authorize?fake=1&run=${run}` };
  }

  private async submitCode(code: string): Promise<SignInResult> {
    if (code.trim() !== FAKE_VALID_CODE)
      return { ok: false, message: 'The code is invalid.' };
    await this.saveLogin();
    return { ok: true };
  }

  /** Saves the fake login where Claude Code keeps its own, never over a real one. */
  private async saveLogin(): Promise<void> {
    const file = this.opts.credentialsFile;
    if (!file) return;
    const existing = await readFile(file, 'utf8').catch(() => null);
    if (existing !== null && !existing.includes(FAKE_CLAUDE_LOGIN)) return;
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(
      file,
      JSON.stringify({ claudeAiOauth: { accessToken: FAKE_CLAUDE_LOGIN } }),
      { mode: 0o600 },
    );
  }

  private waitForDoneFile(): Promise<SignInResult> {
    this.close();
    const file = fakeSignInDoneFile(
      this.opts.doneDir ?? DEFAULT_FAKE_SIGN_IN_DIR,
      this.runId,
    );
    return new Promise((resolve) => {
      const check = () => {
        if (!existsSync(file)) return;
        this.close();
        resolve({ ok: true });
      };
      this.timer = setInterval(check, this.opts.pollMs ?? 500);
      check();
    });
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
