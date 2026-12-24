import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  CHECKPOINT_RESTORE_TIMEOUT_MS,
  currentState,
  fetchAndRestore,
  formatBytes,
  RESTORE_TIMED_OUT_MESSAGE,
  restoreCheckpoint,
  saveCheckpoint,
  STATE_FILE,
  type SavedState,
} from './checkpoint.js';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { OursError } from './errors.js';
import { savePeriodicCheckpoint, serverUnreachable, UNREACHABLE_GRACE_MS } from './checkpoint.js';
import { RunnerApiError } from './api.js';
import { readAll, repoConfig, tempDir, testContext } from './test/helpers.js';

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.t', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

/** A repo at `<workdir>/repos/acme/api` with branches `main` and `gx/run_test` and a `node_modules`. */
function makeRepo(workdir: string): string {
  const dir = join(workdir, 'repos', 'acme', 'api');
  mkdirSync(dir, { recursive: true });
  sh(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.txt'), 'one');
  sh(dir, 'add', '.');
  sh(dir, 'commit', '-q', '-m', 'one');
  sh(dir, 'checkout', '-q', '-b', 'gx/run_test');
  writeFileSync(join(dir, 'b.txt'), 'two');
  sh(dir, 'add', '.');
  sh(dir, 'commit', '-q', '-m', 'two');
  sh(dir, 'branch', 'gx/run_test-t1');
  mkdirSync(join(dir, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', 'dep', 'index.js'), 'x');
  return dir;
}

/** The "gateway": a bare clone of the repo as it was at the start (its `main`). */
function makeGateway(from: string, root: string): string {
  const bare = join(root, 'acme', 'api.git');
  mkdirSync(join(root, 'acme'), { recursive: true });
  sh(root, 'clone', '-q', '--bare', '--branch', 'main', from, bare);
  return root;
}

let t: ReturnType<typeof tempDir>;
let t2: ReturnType<typeof tempDir>;
let t3: ReturnType<typeof tempDir>;

beforeEach(() => {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  t = tempDir();
  t2 = tempDir();
  t3 = tempDir();
});
afterEach(() => {
  t.cleanup();
  t2.cleanup();
  t3.cleanup();
  vi.restoreAllMocks();
});

/** Writes an uploaded checkpoint to a file outside both work folders, as the download would. */
function archiveFile(archive: Buffer): string {
  const file = join(t3.dir, 'checkpoint.tar.gz');
  writeFileSync(file, archive);
  return file;
}

describe('checkpoints', () => {
  it('uploads a stream of one archive with a bundle per repo and state.json, and no node_modules', async () => {
    const repo = repoConfig();
    const { ctx, events } = testContext({ workdir: t.dir, repos: [repo] });
    makeRepo(t.dir);
    ctx.state.phase = 'running';
    ctx.state.tasks.set('1', {
      engineTaskId: '1',
      runRepoId: repo.runRepoId,
      title: 'A',
      spec: 'S',
      dependsOn: [],
      state: 'merged',
    });
    ctx.state.tasks.set('2', {
      engineTaskId: '2',
      runRepoId: repo.runRepoId,
      title: 'B',
      spec: 'S',
      dependsOn: ['1'],
      state: 'running',
    });
    const bodies: unknown[] = [];
    let archive: Buffer | null = null;
    ctx.api.upload = async (_input, body) => {
      bodies.push(body);
      archive = await readAll(body as Readable);
      return { key: 'runs/r/checkpoint.tar.gz' };
    };

    await saveCheckpoint(ctx, 'periodic');

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toBeInstanceOf(Readable);
    expect(Buffer.isBuffer(bodies[0])).toBe(false);
    const file = join(t3.dir, 'a.tar.gz');
    writeFileSync(file, archive!);
    const names = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .map((n) => n.replace(/^\.\//, ''));
    expect(names).toContain(STATE_FILE);
    expect(names).toContain(`bundles/${repo.runRepoId}.bundle`);
    expect(names.some((n) => n.includes('node_modules'))).toBe(false);
    const dir = join(t3.dir, 'x');
    mkdirSync(dir);
    execFileSync('tar', ['-xzf', file, '-C', dir]);
    const saved = JSON.parse(
      readFileSync(join(dir, STATE_FILE), 'utf8'),
    ) as SavedState;
    expect(saved).toEqual(currentState(ctx));
    expect(saved.tasks.map((x) => [x.engineTaskId, x.state])).toEqual([
      ['1', 'merged'],
      ['2', 'running'],
    ]);
    expect(events).toEqual([
      {
        type: 'checkpoint_saved',
        key: expect.any(String),
        reason: 'periodic',
        phase: 'running',
        savedAt: expect.any(String),
        mergedEngineTaskIds: ['1'],
        sizeBytes: expect.any(Number),
      },
    ]);
  });

  it('reports a failed checkpoint as an ours error, and the third in a row throws an OursError', async () => {
    const { ctx, events } = testContext({ workdir: t.dir, repos: [repoConfig()] });
    ctx.api.upload = async () => {
      throw new Error('storage down');
    };
    await savePeriodicCheckpoint(ctx);
    await savePeriodicCheckpoint(ctx);
    await expect(savePeriodicCheckpoint(ctx)).rejects.toBeInstanceOf(OursError);
    expect(
      events.filter((e) => e.type === 'error' && e.step === 'checkpoint_failed'),
    ).toHaveLength(3);
    // A success in between resets the count.
    ctx.api.upload = async (_i, body) => {
      await readAll(body as Readable);
      return { key: 'k' };
    };
    await savePeriodicCheckpoint(ctx);
    ctx.api.upload = async () => {
      throw new Error('storage down');
    };
    await savePeriodicCheckpoint(ctx);
    await savePeriodicCheckpoint(ctx);
  });

  it('doesn’t count a save that failed because the server is down (a deploy)', async () => {
    const { ctx, events } = testContext({ workdir: t.dir, repos: [repoConfig()] });
    const refused = () =>
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3000'), {
          code: 'ECONNREFUSED',
        }),
      });
    ctx.api.upload = async () => {
      throw refused();
    };
    for (let i = 0; i < 5; i++) await savePeriodicCheckpoint(ctx);
    ctx.api.upload = async () => {
      throw new RunnerApiError(503, 'Service Unavailable', '/runner/v1/uploads');
    };
    for (let i = 0; i < 5; i++) await savePeriodicCheckpoint(ctx);
    expect(events.filter((e) => e.type === 'error')).toEqual([]);

    // Other failures still count: the third in a row throws.
    ctx.api.upload = async () => {
      throw new Error('storage down');
    };
    await savePeriodicCheckpoint(ctx);
    await savePeriodicCheckpoint(ctx);
    await expect(savePeriodicCheckpoint(ctx)).rejects.toBeInstanceOf(OursError);
  });

  it('counts “server can’t be reached” failures once they have lasted 30 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { ctx, events } = testContext({ workdir: t.dir, repos: [repoConfig()] });
      ctx.api.upload = async () => {
        throw new RunnerApiError(503, 'Service Unavailable', '/runner/v1/uploads');
      };
      await savePeriodicCheckpoint(ctx);
      vi.advanceTimersByTime(UNREACHABLE_GRACE_MS - 60_000);
      await savePeriodicCheckpoint(ctx);
      expect(events.filter((e) => e.type === 'error')).toEqual([]);

      // Past 30 minutes it's a lasting failure: each one counts, and the third throws.
      vi.advanceTimersByTime(60_000);
      await savePeriodicCheckpoint(ctx);
      await savePeriodicCheckpoint(ctx);
      await expect(savePeriodicCheckpoint(ctx)).rejects.toBeInstanceOf(OursError);
      expect(
        events.filter((e) => e.type === 'error' && e.step === 'checkpoint_failed'),
      ).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells a server that can’t be reached from other failures', () => {
    const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    expect(serverUnreachable(new TypeError('fetch failed', { cause }))).toBe(true);
    expect(serverUnreachable(new RunnerApiError(502, '', 'upload'))).toBe(true);
    expect(serverUnreachable(new RunnerApiError(500, '', 'upload'))).toBe(false);
    expect(serverUnreachable(new RunnerApiError(410, 'stale_sandbox', 'upload'))).toBe(false);
    expect(serverUnreachable(new Error('storage down'))).toBe(false);
  });

  it('keeps at most one save running at a time', async () => {
    const { ctx } = testContext({ workdir: t.dir, repos: [repoConfig()] });
    let running = 0;
    let most = 0;
    const upload = ctx.api.upload.bind(ctx.api);
    ctx.api.upload = async (input, body) => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 20));
      running--;
      return upload(input, body);
    };
    await Promise.all([
      saveCheckpoint(ctx, 'periodic'),
      saveCheckpoint(ctx, 'periodic'),
      saveCheckpoint(ctx, 'pause'),
    ]);
    expect(most).toBe(1);
  });

  it('restores the work folder and state; merged tasks stay merged, the rest start again', async () => {
    const repo = repoConfig();
    const first = testContext({ workdir: t.dir, repos: [repo] });
    first.ctx.state.phase = 'running';
    for (const [id, state] of [
      ['1', 'merged'],
      ['2', 'merging'],
      ['3', 'running'],
      ['4', 'dropped'],
    ] as const) {
      first.ctx.state.tasks.set(id, {
        engineTaskId: id,
        runRepoId: repo.runRepoId,
        title: id,
        spec: 'S',
        dependsOn: [],
        state,
      });
    }
    first.ctx.state.setups.set(repo.runRepoId, {
      spec: {
        install: ['mkdir -p node_modules && echo ok > node_modules/installed'],
        build: [],
        lint: [],
        test: [],
        env: {},
        secrets: [],
      } as never,
      baselineFailures: [{ name: 'auth.spec', secrets: [] }],
    });
    const testCases = [
      {
        id: 'TP-1',
        title: 'Add an item',
        steps: ['Open /items'],
        expected: 'It is listed',
        runRepoId: repo.runRepoId,
      },
      {
        id: 'TP-2',
        title: 'Together',
        steps: ['cd repos/web'],
        expected: 'It works',
        runRepoId: null,
      },
    ];
    first.ctx.state.testCases = testCases;
    makeRepo(t.dir);
    const gateway = makeGateway(join(t.dir, 'repos', 'acme', 'api'), join(t3.dir, 'gw'));
    let archive: Buffer | null = null;
    first.ctx.api.upload = async (_input, body) => {
      archive = await readAll(body as Readable);
      return { key: 'runs/r/checkpoint.tar.gz' };
    };
    await saveCheckpoint(first.ctx, 'periodic');

    const second = testContext({
      workdir: t2.dir,
      repos: [repo],
      gitUrl: gateway,
      restore: { checkpointUrl: 'http://x', mergedEngineTaskIds: ['1', '2'] },
    });
    const phase = await restoreCheckpoint(second.ctx, archiveFile(archive!), ['1', '2']);
    expect(phase).toBe('running');
    expect(second.ctx.restored).toEqual({ phase: 'running' });
    const restored = join(t2.dir, 'repos', 'acme', 'api');
    // Every branch the run made is back, the work branch is checked out, no dependencies.
    expect(sh(restored, 'branch', '--format=%(refname:short)').split('\n').sort()).toEqual(
      ['gx/run_test', 'gx/run_test-t1', 'main'],
    );
    expect(sh(restored, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('gx/run_test');
    expect(readFileSync(join(restored, 'b.txt'), 'utf8')).toBe('two');
    // The saved setup's install ran again.
    expect(existsSync(join(restored, 'node_modules', 'installed'))).toBe(true);
    expect(
      [...second.ctx.state.tasks.values()].map((x) => [
        x.engineTaskId,
        x.state,
      ]),
    ).toEqual([
      ['1', 'merged'],
      // The server says it merged before the loss.
      ['2', 'merged'],
      ['3', 'not_started'],
      ['4', 'dropped'],
    ]);
    expect(
      second.ctx.state.setups.get(repo.runRepoId)?.baselineFailures,
    ).toEqual([{ name: 'auth.spec', secrets: [] }]);
    // The engine is resumed on the same test plan.
    expect(second.ctx.state.testCases).toEqual(testCases);
  });

  it('keeps each slice’s state, reason and branch heads across a restore', async () => {
    const repo = repoConfig();
    const first = testContext({ workdir: t.dir, repos: [repo] });
    first.ctx.state.phase = 'running';
    makeRepo(t.dir);
    first.ctx.state.slices = [
      { seq: 1, title: 'A', summary: 'a', parentSeq: null, repos: [repo.runRepoId] },
      { seq: 2, title: 'B', summary: 'b', parentSeq: 1, repos: [repo.runRepoId] },
    ];
    first.ctx.state.sliceStates = {
      '1': { state: 'passed', heads: { [repo.runRepoId]: 'f'.repeat(40) } },
      '2': { state: 'running' },
    };
    let archive: Buffer | null = null;
    first.ctx.api.upload = async (_input, body) => {
      archive = await readAll(body as Readable);
      return { key: 'runs/r/checkpoint.tar.gz' };
    };
    await saveCheckpoint(first.ctx, 'periodic');
    expect(currentState(first.ctx).sliceStates).toEqual(first.ctx.state.sliceStates);

    const second = testContext({
      workdir: t2.dir,
      repos: [repo],
      gitUrl: makeGateway(join(t.dir, 'repos', 'acme', 'api'), join(t3.dir, 'gw')),
    });
    await restoreCheckpoint(second.ctx, archiveFile(archive!), []);
    expect(second.ctx.state.sliceStates).toEqual({
      '1': { state: 'passed', heads: { [repo.runRepoId]: 'f'.repeat(40) } },
      '2': { state: 'running' },
    });
  });
});

describe('fetchAndRestore', () => {
  /** A checkpoint with a `state.json` in `phase`, as a file in `t3`. */
  async function checkpointFile(): Promise<string> {
    const first = testContext({ workdir: t.dir, repos: [repoConfig()] });
    first.ctx.state.phase = 'running';
    makeRepo(t.dir);
    let archive: Buffer | null = null;
    first.ctx.api.upload = async (_input, body) => {
      archive = await readAll(body as Readable);
      return { key: 'k' };
    };
    makeGateway(join(t.dir, 'repos', 'acme', 'api'), join(t3.dir, 'gw'));
    await saveCheckpoint(first.ctx, 'periodic');
    return archiveFile(archive!);
  }

  it('streams the checkpoint to a file, restores state.json from it and reports the size', async () => {
    const source = await checkpointFile();
    const { ctx, progress } = testContext({ workdir: t2.dir, repos: [repoConfig()], gitUrl: join(t3.dir, 'gw') });
    const urls: string[] = [];
    ctx.api.downloadToFile = async (url, file, opts) => {
      urls.push(url);
      opts?.onResponse?.(1.8 * 1024 ** 3);
      copyFileSync(source, file);
      return { bytes: 1.8 * 1024 ** 3 };
    };
    let restoredFrom = '';
    await fetchAndRestore(ctx, 'http://store/checkpoint', async (file, signal) => {
      restoredFrom = file;
      await restoreCheckpoint(ctx, file, [], { signal });
    });
    expect(urls).toEqual(['http://store/checkpoint']);
    expect(ctx.state.phase).toBe('running');
    expect(progress).toEqual([
      'Restoring the saved work (1.8 GB)',
      'Restored the saved work',
    ]);
    // The temp file is gone once restored.
    expect(existsSync(restoredFrom)).toBe(false);
  });

  it('says "Restoring the saved work" without a size', async () => {
    const source = await checkpointFile();
    const { ctx, progress } = testContext({ workdir: t2.dir, repos: [repoConfig()], gitUrl: join(t3.dir, 'gw') });
    ctx.api.downloadToFile = async (_url, file, opts) => {
      opts?.onResponse?.(null);
      copyFileSync(source, file);
      return { bytes: null };
    };
    await fetchAndRestore(ctx, 'http://x', (file) =>
      restoreCheckpoint(ctx, file, []).then(() => {}),
    );
    expect(progress).toEqual(['Restoring the saved work', 'Restored the saved work']);
  });

  it('times out when the download and the unpacking take longer than the limit, and aborts the download', async () => {
    const { ctx, progress } = testContext({ workdir: t2.dir, repos: [repoConfig()] });
    ctx.env = { ...ctx.env, GX_CHECKPOINT_RESTORE_TIMEOUT_MS: 1000 };
    let aborted = false;
    ctx.api.downloadToFile = (_url, _file, opts) =>
      new Promise((_, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      });
    const restore = vi.fn(async () => {});
    const started = Date.now();
    await expect(fetchAndRestore(ctx, 'http://x', restore)).rejects.toThrow(
      RESTORE_TIMED_OUT_MESSAGE,
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(950);
    expect(aborted).toBe(true);
    expect(restore).not.toHaveBeenCalled();
    expect(progress).not.toContain('Restored the saved work');
  });

  it('passes a download failure through', async () => {
    const { ctx } = testContext({ workdir: t2.dir, repos: [repoConfig()] });
    ctx.api.downloadToFile = async () => {
      throw new Error('download answered 403: nope');
    };
    await expect(fetchAndRestore(ctx, 'http://x', async () => {})).rejects.toThrow(
      /403/,
    );
  });

  it('formats sizes for the Activity feed', () => {
    expect(CHECKPOINT_RESTORE_TIMEOUT_MS).toBe(20 * 60_000);
    expect(formatBytes(512)).toBe('512 bytes');
    expect(formatBytes(512 * 1024)).toBe('512 KB');
    expect(formatBytes(25 * 1024 ** 2)).toBe('25 MB');
    expect(formatBytes(1.8 * 1024 ** 3)).toBe('1.8 GB');
    expect(formatBytes(2 * 1024 ** 3)).toBe('2 GB');
  });
});
