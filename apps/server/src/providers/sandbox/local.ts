import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PauseNotSupported,
  SANDBOX_CAPABILITIES,
  sandboxSuffix,
  type ListedSandbox,
  type SandboxCapabilities,
  type SandboxProvider,
  type SandboxSpec,
  type SandboxState,
} from './types.js';

/** `apps/server/{src,dist}/providers/sandbox/` → the repository root. */
export const REPO_ROOT = fileURLToPath(
  new URL('../../../../../', import.meta.url),
);
export const RUNNER_DIR = join(REPO_ROOT, 'apps/runner');
export const RUNNER_MAIN = join(RUNNER_DIR, 'src/main.ts');

interface LocalMeta {
  runId: string;
  generation: number;
  /** Absent in sandboxes made before it was written. */
  job?: 'main' | 'slice' | 'demo';
  sliceId?: string | null;
  pid: number;
  state: 'running' | 'paused' | 'stopped';
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Sends `signal` to the runner's process group (it's started detached), falling back to the pid. */
function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
    return;
  } catch {
    /* no group: try the process itself */
  }
  try {
    process.kill(pid, sig);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
  }
}

/**
 * Dev and tests: each sandbox is a folder `<root>/<runId>-g<generation>/` (with `work/`,
 * `meta.json` and `runner.log`) and a local `node` process running the runner. Pause and
 * resume are `SIGSTOP` and `SIGCONT`. It can't enforce `allowOut`; the runner still gets
 * `HTTPS_PROXY` from the spec's env.
 */
export class LocalSandboxProvider implements SandboxProvider {
  readonly capabilities: SandboxCapabilities;
  readonly root: string;
  private readonly args: string[];

  /**
   * `opts.args` replaces the runner's node arguments (tests run a stand-in script). `opts.pause`
   * `none` (config `LOCAL_SANDBOX_PAUSE`, dev and tests only) makes it unable to pause, as an OpenShift pod.
   */
  constructor(
    root: string,
    opts: { args?: string[]; pause?: SandboxCapabilities['pause'] } = {},
  ) {
    this.capabilities = {
      ...SANDBOX_CAPABILITIES.local,
      pause: opts.pause ?? SANDBOX_CAPABILITIES.local.pause,
    };
    this.root = resolve(root);
    this.args = opts.args ?? [
      '--conditions=@graph-execution-cloud/source',
      '--import',
      'tsx',
      RUNNER_MAIN,
    ];
  }

  private folder(providerId: string): string {
    if (!/^[\w-]+-g\d+$/.test(providerId))
      throw new Error(`Invalid local sandbox id: ${providerId}`);
    return join(this.root, providerId);
  }

  private async readMeta(providerId: string): Promise<LocalMeta | null> {
    try {
      return JSON.parse(
        await readFile(join(this.folder(providerId), 'meta.json'), 'utf8'),
      ) as LocalMeta;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  private async writeMeta(providerId: string, meta: LocalMeta): Promise<void> {
    const path = join(this.folder(providerId), 'meta.json');
    await writeFile(`${path}.tmp`, JSON.stringify(meta));
    await rename(`${path}.tmp`, path);
  }

  private stateOf(meta: LocalMeta | null): SandboxState {
    if (!meta) return 'missing';
    if (!alive(meta.pid)) return 'stopped';
    return meta.state === 'paused' ? 'paused' : 'running';
  }

  async create(spec: SandboxSpec): Promise<{ providerId: string }> {
    const providerId = `${spec.runId}${sandboxSuffix(spec.job, spec.slot)}-g${spec.generation}`;
    const dir = this.folder(providerId);
    const work = join(dir, 'work');
    await mkdir(work, { recursive: true });

    const log = openSync(join(dir, 'runner.log'), 'a');
    let pid: number | undefined;
    try {
      const child = spawn(process.execPath, this.args, {
        // `tsx` resolves from the runner package, where it's a dev dependency.
        cwd: RUNNER_DIR,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: dir,
          ...spec.env,
          GX_WORKDIR: work,
        },
        stdio: ['ignore', log, log],
        detached: true,
      });
      child.on('error', () => {});
      child.unref();
      pid = child.pid;
    } finally {
      closeSync(log);
    }
    if (!pid) throw new Error('Could not start the local runner process');
    await this.writeMeta(providerId, {
      runId: spec.runId,
      generation: spec.generation,
      job: spec.job ?? 'main',
      sliceId: spec.slot ?? null,
      pid,
      state: 'running',
    });
    return { providerId };
  }

  async findByTags(
    runId: string,
    generation: number,
    job?: 'main' | 'slice' | 'demo',
    slot?: string,
  ): Promise<{ providerId: string; state: SandboxState } | null> {
    const providerId = `${runId}${sandboxSuffix(job, slot)}-g${generation}`;
    const meta = await this.readMeta(providerId);
    if (!meta) return null;
    return { providerId, state: this.stateOf(meta) };
  }

  async state(providerId: string): Promise<SandboxState> {
    return this.stateOf(await this.readMeta(providerId));
  }

  async pause(providerId: string): Promise<void> {
    if (this.capabilities.pause === 'none') throw new PauseNotSupported('local');
    const meta = await this.readMeta(providerId);
    if (!meta || !alive(meta.pid)) return;
    signal(meta.pid, 'SIGSTOP');
    await this.writeMeta(providerId, { ...meta, state: 'paused' });
  }

  async resume(providerId: string): Promise<void> {
    if (this.capabilities.pause === 'none') throw new PauseNotSupported('local');
    const meta = await this.readMeta(providerId);
    if (!meta || !alive(meta.pid)) return;
    signal(meta.pid, 'SIGCONT');
    await this.writeMeta(providerId, { ...meta, state: 'running' });
  }

  /** Signals the runner's process group; `meta.json` stays as it is (a crash or a hang, not a pause). */
  async signalRunner(
    providerId: string,
    sig: 'SIGKILL' | 'SIGSTOP',
  ): Promise<boolean> {
    const meta = await this.readMeta(providerId);
    if (!meta || !alive(meta.pid)) return false;
    signal(meta.pid, sig);
    return true;
  }

  /** Kills the runner and removes the folder. A missing sandbox is fine. */
  async destroy(providerId: string): Promise<void> {
    const meta = await this.readMeta(providerId);
    if (meta && alive(meta.pid)) signal(meta.pid, 'SIGKILL');
    await rm(this.folder(providerId), { recursive: true, force: true });
  }

  async list(): Promise<ListedSandbox[]> {
    if (!existsSync(this.root)) return [];
    const out: ListedSandbox[] = [];
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[\w-]+-g\d+$/.test(entry.name)) continue;
      const meta = await this.readMeta(entry.name).catch(() => null);
      if (meta)
        out.push({
          providerId: entry.name,
          runId: meta.runId,
          generation: meta.generation,
          job: meta.job ?? null,
          sliceId: meta.sliceId ?? null,
        });
    }
    return out;
  }
}
