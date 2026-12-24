import { execFileSync } from 'node:child_process';
import type { SignInFlow, SignInResult } from '../sign-in.js';

/**
 * The real sign-in: the unmodified Claude Code CLI's own login, run in a pseudo-terminal as
 * the agent user. Claude Code keeps the sign-in in the sandbox; it's never sent anywhere
 * else (PRD §8.3). The code is written to the CLI and never logged or reported.
 */

/** Claude Code's sign-in command (`claude auth login --claudeai`: sign in with a Claude subscription). */
export const CLAUDE_SIGN_IN_COMMAND = {
  file: 'claude',
  args: ['auth', 'login', '--claudeai'],
} as const;

/**
 * The sign-in link the CLI prints. It only counts once whitespace follows it: the pty delivers
 * output in chunks, and a link at the end of a chunk may not have arrived in full yet.
 */
export const SIGN_IN_URL_RE =
  /(https:\/\/(?:claude\.ai|claude\.com|console\.anthropic\.com)\/\S+)\s/;
const SUCCESS_RE =
  /(login|sign[- ]?in)\s+(was\s+)?successful|logged\s+in|signed\s+in|authenticat(ed|ion)\s+successful/i;
const FAILURE_RE = /invalid|expired|failed|error|denied|try again/i;
// eslint-disable-next-line no-control-regex
export const ANSI_RE =
  /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007|\u001b[()][A-Za-z0-9]|\u001b[=>]/g;

/** The part of `node-pty`'s process the sign-in uses (a stub in tests). */
export interface PtyProcess {
  onData(cb: (data: string) => void): unknown;
  onExit(cb: (e: { exitCode: number }) => void): unknown;
  write(data: string): void;
  kill(signal?: string): void;
}

export interface PtySpawnOptions {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
  uid?: number;
  gid?: number;
}

export type SpawnPty = (
  file: string,
  args: string[],
  opts: PtySpawnOptions,
) => PtyProcess | Promise<PtyProcess>;

/** Spawns with `node-pty`, loaded only when a real sign-in starts. */
export const spawnNodePty: SpawnPty = async (file, args, opts) => {
  const pty = await import('node-pty');
  return pty.spawn(file, args, opts);
};

export interface ClaudeCodeSignInOptions {
  spawn?: SpawnPty;
  /** The unprivileged user the agents run as; the runner's own user when unset. */
  agentUser?: { uid: number; gid: number; home: string } | null;
  cwd: string;
  /** The env the CLI gets (the gateway's proxy). The run token stays out of it apart from the proxy URL. */
  env?: Record<string, string | undefined>;
  urlTimeoutMs?: number;
  submitTimeoutMs?: number;
}

/** The agent user's uid, gid and home, from its name. */
export function resolveAgentUser(
  name: string,
  home?: string,
): { uid: number; gid: number; home: string } {
  const id = (flag: string) =>
    Number.parseInt(
      execFileSync('id', [flag, name], { encoding: 'utf8' }).trim(),
      10,
    );
  return { uid: id('-u'), gid: id('-g'), home: home ?? `/home/${name}` };
}

export class ClaudeCodeSignIn implements SignInFlow {
  private proc: PtyProcess | null = null;
  private output = '';
  private exited: { exitCode: number } | null = null;
  private listeners: Array<() => void> = [];

  constructor(private readonly opts: ClaudeCodeSignInOptions) {}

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

  async start(): Promise<{ url: string }> {
    this.close();
    const spawn = this.opts.spawn ?? spawnNodePty;
    const user = this.opts.agentUser ?? null;
    const src = this.opts.env ?? process.env;
    const env: Record<string, string> = {
      TERM: 'xterm-256color',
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
      CLAUDE_SIGN_IN_COMMAND.file,
      [...CLAUDE_SIGN_IN_COMMAND.args],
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
    const url = await this.waitFor<string | Error>(
      () => {
        const m = SIGN_IN_URL_RE.exec(this.output);
        if (m) return m[1];
        if (this.exited)
          return new Error(
            `Claude Code's sign-in exited (code ${this.exited.exitCode}) before showing a link`,
          );
        return undefined;
      },
      this.opts.urlTimeoutMs ?? 60_000,
      () => new Error("Claude Code's sign-in didn't show a link in time"),
    );
    if (url instanceof Error) {
      this.close();
      throw url;
    }
    // Only output after the link counts as the answer to the code.
    this.output = '';
    return { url };
  }

  async submit(code: string): Promise<SignInResult> {
    const proc = this.proc;
    if (!proc || this.exited)
      return {
        ok: false,
        message: "Claude Code's sign-in isn't waiting for a code.",
      };
    this.output = '';
    proc.write(`${code.trim()}\r`);
    const rejected: SignInResult = {
      ok: false,
      message: "Claude Code didn't accept the code.",
    };
    const result = await this.waitFor<SignInResult>(
      () => {
        if (this.exited)
          return this.exited.exitCode === 0 ? { ok: true } : rejected;
        // The CLI may echo the code: look only at what it says, never report it.
        const said = this.output.split(code.trim()).join(' ');
        if (SUCCESS_RE.test(said)) return { ok: true };
        if (FAILURE_RE.test(said)) return rejected;
        return undefined;
      },
      this.opts.submitTimeoutMs ?? 12_000,
      () => ({ ok: false, message: "Claude Code didn't answer in time." }),
    );
    if (result.ok && !this.exited) {
      // Let the CLI finish saving the sign-in before it's stopped.
      await this.waitFor(
        () => (this.exited ? true : undefined),
        5_000,
        () => true,
      );
    }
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
