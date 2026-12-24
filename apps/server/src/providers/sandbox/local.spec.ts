import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalSandboxProvider, RUNNER_MAIN } from './local.js';
import { PauseNotSupported } from './types.js';

let root: string;
let provider: LocalSandboxProvider;

// A stand-in runner: prints its env and stays alive.
const SCRIPT = `console.log(JSON.stringify({ GX_WORKDIR: process.env.GX_WORKDIR, GX_RUN_TOKEN: process.env.GX_RUN_TOKEN, HOME: process.env.HOME, SECRET: process.env.SHOULD_NOT_LEAK ?? null })); setInterval(() => {}, 1000);`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gx-local-sandbox-'));
  provider = new LocalSandboxProvider(root, { args: ['-e', SCRIPT] });
});
afterEach(async () => {
  for (const s of await provider.list()) await provider.destroy(s.providerId);
  rmSync(root, { recursive: true, force: true });
});

const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};

const spec = (runId: string, generation = 1) => ({
  runId,
  generation,
  env: { GX_RUN_TOKEN: 'gxr_token' },
  allowOut: ['api.test'],
  maxLifetimeSeconds: 60,
  resources: { cpu: 2048, memoryMb: 4096, diskGb: 20 },
});

describe('LocalSandboxProvider', () => {
  it('resolves the runner from the repository root', () => {
    expect(existsSync(RUNNER_MAIN)).toBe(true);
  });

  it('creates a folder and a process with a minimal env, and finds it by tags', async () => {
    process.env.SHOULD_NOT_LEAK = 'leak';
    const runId = '0190a000-0000-7000-8000-000000000001';
    const { providerId } = await provider.create(spec(runId));
    delete process.env.SHOULD_NOT_LEAK;
    expect(providerId).toBe(`${runId}-g1`);
    const dir = join(root, providerId);
    expect(existsSync(join(dir, 'work'))).toBe(true);
    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
    expect(meta).toMatchObject({ runId, generation: 1, state: 'running' });
    expect(meta.pid).toBeGreaterThan(0);

    await waitFor(
      () =>
        existsSync(join(dir, 'runner.log')) &&
        readFileSync(join(dir, 'runner.log'), 'utf8').includes('}'),
    );
    const printed = JSON.parse(
      readFileSync(join(dir, 'runner.log'), 'utf8').trim().split('\n')[0]!,
    );
    expect(printed).toEqual({
      GX_WORKDIR: join(dir, 'work'),
      GX_RUN_TOKEN: 'gxr_token',
      HOME: dir,
      SECRET: null,
    });

    expect(await provider.findByTags(runId, 1)).toEqual({
      providerId,
      state: 'running',
    });
    expect(await provider.findByTags(runId, 2)).toBeNull();
    expect(await provider.list()).toEqual([
      { providerId, runId, generation: 1, job: 'main', sliceId: null },
    ]);
  });

  it('freezes by default; with pause none it reports it and refuses pause and resume', async () => {
    expect(provider.capabilities.pause).toBe('freeze');
    const p = new LocalSandboxProvider(root, { args: ['-e', SCRIPT], pause: 'none' });
    expect(p.capabilities).toMatchObject({ pause: 'none', isolation: 'none' });
    const runId = '0190a000-0000-7000-8000-000000000009';
    const { providerId } = await p.create(spec(runId));
    await expect(p.pause(providerId)).rejects.toBeInstanceOf(PauseNotSupported);
    await expect(p.resume(providerId)).rejects.toBeInstanceOf(PauseNotSupported);
    expect(await p.state(providerId)).toBe('running');
  });

  it('pauses, resumes and destroys', async () => {
    const runId = '0190a000-0000-7000-8000-000000000002';
    const { providerId } = await provider.create(spec(runId));
    await provider.pause(providerId);
    expect(await provider.state(providerId)).toBe('paused');
    await provider.resume(providerId);
    expect(await provider.state(providerId)).toBe('running');
    const { pid } = JSON.parse(
      readFileSync(join(root, providerId, 'meta.json'), 'utf8'),
    );
    await provider.destroy(providerId);
    expect(await provider.state(providerId)).toBe('missing');
    expect(existsSync(join(root, providerId))).toBe(false);
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
    // A missing sandbox is fine.
    await provider.destroy(providerId);
  });

  it('signals a runner without recording it: SIGSTOP still reads running, SIGKILL stopped', async () => {
    const { providerId } = await provider.create(
      spec('0190a000-0000-7000-8000-000000000004'),
    );
    const meta = () => readFileSync(join(root, providerId, 'meta.json'), 'utf8');
    const before = meta();
    expect(await provider.signalRunner(providerId, 'SIGSTOP')).toBe(true);
    expect(await provider.state(providerId)).toBe('running');
    expect(meta()).toBe(before);
    expect(await provider.signalRunner(providerId, 'SIGKILL')).toBe(true);
    await waitFor(async () => (await provider.state(providerId)) === 'stopped');
    expect(meta()).toBe(before);
    expect(await provider.signalRunner(providerId, 'SIGKILL')).toBe(false);
    expect(await provider.signalRunner('nope-g1', 'SIGKILL')).toBe(false);
  });

  it('reports stopped when the process is gone', async () => {
    const p = new LocalSandboxProvider(root, {
      args: ['-e', 'process.exit(0)'],
    });
    const { providerId } = await p.create(
      spec('0190a000-0000-7000-8000-000000000003'),
    );
    await waitFor(async () => (await p.state(providerId)) === 'stopped');
  });
});
