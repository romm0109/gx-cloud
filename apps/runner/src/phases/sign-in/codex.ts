import type { SignInFlow, SignInLink, SignInResult } from '../sign-in.js';
import {
  ANSI_RE,
  spawnNodePty,
  type PtyProcess,
  type SpawnPty,
} from './claude-code.js';

/**
 * A Codex subscription run's sign-in: the unmodified Codex CLI's device code login
 * (`codex login --device-auth`), run in a pseudo-terminal as the agent user. It prints a link
 * and a one-time code; the user opens the link, signs in with their ChatGPT account and enters
 * the code there. Nothing comes back to us: the CLI exits 0 once they've signed in. Codex keeps
 * the sign-in in the agent user's home, in the sandbox (PRD §8.3).
 */

/** Codex's device sign-in command. */
export const CODEX_SIGN_IN_COMMAND = {
  file: 'codex',
  args: ['login', '--device-auth'],
} as const;

/** The device link. It only counts once whitespace follows it (the pty delivers output in chunks). */
export const CODEX_SIGN_IN_URL_RE = /(https:\/\/auth\.openai\.com\/\S+)\s/;
/** The one-time code, e.g. `ABCD-1234`, once whitespace follows it. */
export const CODEX_USER_CODE_RE =
  /(?<![A-Za-z0-9-])([A-Z0-9]{4}-[A-Z0-9]{4,5})(?=\s)/;

/** How long a device code lasts (the CLI says "expires in 15 minutes"). */
export const CODEX_CODE_TTL_MS = 15 * 60_000;

export interface CodexSignInOptions {
  spawn?: SpawnPty;
  /** The unprivileged user the agents run as; the runner's own user when unset. */
  agentUser?: { uid: number; gid: number; home: string } | null;
  cwd: string;
  /** The env the CLI's variables come from (`process.env` by default). The run token stays out. */
  env?: Record<string, string | undefined>;
  /** How long the CLI may take to show the link and code. */
  urlTimeoutMs?: number;
  /** After this long without a sign-in the code has expired: the CLI is stopped and started again. */
  codeTtlMs?: number;
}

export class CodexSignIn implements SignInFlow {
  private proc: PtyProcess | null = null;
  private output = '';
  private exited: { exitCode: number } | null = null;
  private listeners: Array<() => void> = [];

  constructor(private readonly opts: CodexSignInOptions) {}

  private changed(): void {
    for (const l of [...this.listeners]) l();
  }

  /** Resolves with `check()`'s first non-undefined answer after each output or exit, or `onTimeout()`. */
  private waitFor<T>(
    check: () => T | undefined,
    timeoutMs: number,
    onTimeout: () => T,
  ): Promise<T> {
    return new Promise((resolve) => {
      const done = (v: T) => {
        clearTimeout(timer);
        this.listeners = this.listeners.filter((l) => l !== listener);
        resolve(v);
      };
      const listener = () => {
        const v = check();
        if (v !== undefined) done(v);
      };
      const timer = setTimeout(() => done(onTimeout()), timeoutMs);
      this.listeners.push(listener);
      listener();
    });
  }

  async start(): Promise<SignInLink> {
    this.close();
    const spawn = this.opts.spawn ?? spawnNodePty;
    const user = this.opts.agentUser ?? null;
    const src = this.opts.env ?? process.env;
    const env: Record<string, string> = {
      TERM: 'xterm-256color',
      // Never try to open a browser in the sandbox: the user opens the link.
      BROWSER: 'none',
      LANG: 'C.UTF-8',
    };
    for (const k of [
      'PATH',
      'HOME',
      'HTTPS_PROXY',
      'https_proxy',
      'NO_PROXY',
      'no_proxy',
      'NODE_EXTRA_CA_CERTS',
    ]) {
      const v = src[k];
      if (v) env[k] = v;
    }
    if (user) env.HOME = user.home;
    this.output = '';
    this.exited = null;
    const proc = await spawn(
      CODEX_SIGN_IN_COMMAND.file,
      [...CODEX_SIGN_IN_COMMAND.args],
      {
        name: 'xterm-256color',
        // Wide enough that the link is never wrapped.
        cols: 4000,
        rows: 40,
        cwd: this.opts.cwd,
        env,
        ...(user ? { uid: user.uid, gid: user.gid } : {}),
      },
    );
    this.proc = proc;
    proc.onData((d) => {
      if (this.proc !== proc) return;
      this.output += d.replace(ANSI_RE, '');
      if (this.output.length > 64_000) this.output = this.output.slice(-32_000);
      this.changed();
    });
    proc.onExit((e) => {
      if (this.proc !== proc) return;
      this.exited = e;
      this.changed();
    });
    const link = await this.waitFor<SignInLink | Error>(
      () => {
        const url = CODEX_SIGN_IN_URL_RE.exec(this.output);
        // The code is looked for after the link only, so nothing in the link counts as one.
        const after = url
          ? this.output.slice(url.index + url[0].length - 1)
          : '';
        const code = url ? CODEX_USER_CODE_RE.exec(after) : null;
        if (url && code) return { url: url[1]!, userCode: code[1]! };
        if (this.exited)
          return new Error(
            `Codex's sign-in exited (code ${this.exited.exitCode}) before showing a link and code`,
          );
        return undefined;
      },
      this.opts.urlTimeoutMs ?? 60_000,
      () => new Error("Codex's sign-in didn't show a link and code in time"),
    );
    if (link instanceof Error) {
      this.close();
      throw link;
    }
    return link;
  }

  /** Resolves once the CLI exits: ok on exit 0; not ok on another exit or once the code expired. */
  async wait(): Promise<SignInResult> {
    if (!this.proc && !this.exited)
      return { ok: false, message: "Codex's sign-in isn't running." };
    const result = await this.waitFor<SignInResult>(
      () =>
        this.exited
          ? this.exited.exitCode === 0
            ? { ok: true }
            : {
                ok: false,
                message: `Codex's sign-in exited with code ${this.exited.exitCode}`,
              }
          : undefined,
      this.opts.codeTtlMs ?? CODEX_CODE_TTL_MS,
      () => ({ ok: false, message: 'The sign-in code expired.' }),
    );
    this.close();
    return result;
  }

  close(): void {
    const proc = this.proc;
    this.proc = null;
    if (proc && !this.exited) {
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
    }
  }
}
