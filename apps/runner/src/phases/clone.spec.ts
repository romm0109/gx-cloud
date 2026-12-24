import { git } from '../git.js';
import { repoDir } from '../repos.js';
import {
  bareRepo,
  repoConfig,
  sh,
  startGitServer,
  tempDir,
  testContext,
  writeFiles,
} from '../test/helpers.js';
import { clonePhase } from './clone.js';

const TOKEN = 'gxr_clone_test_token_42';

describe('clonePhase', () => {
  let t: ReturnType<typeof tempDir>;
  let server: Awaited<ReturnType<typeof startGitServer>>;
  beforeEach(async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    t = tempDir();
    server = await startGitServer(`${t.dir}/remote`, TOKEN);
  });
  afterEach(async () => {
    await server.close();
    t.cleanup();
    vi.restoreAllMocks();
  });

  it('clones through the git proxy and ends on the head branch at the base sha', async () => {
    const base = await bareRepo(`${t.dir}/remote`, 'acme/api', {
      'package.json': '{"name":"api"}',
    });
    // A later commit on main: the clone must still be at the run's base.
    const work = `${t.dir}/later`;
    await sh(['clone', '--quiet', `${t.dir}/remote/acme/api.git`, work]);
    writeFiles(work, { 'later.txt': 'x' });
    await sh(['add', '-A'], work);
    await sh(['commit', '--quiet', '-m', 'Later'], work);
    await sh(['push', '--quiet', 'origin', 'HEAD:main'], work);

    const repo = repoConfig({ baseSha: base, headBranch: 'gx/run_abc' });
    const { ctx, events, progress } = testContext({
      workdir: `${t.dir}/work`,
      repos: [repo],
      gitUrl: `${server.url}/`,
      token: TOKEN,
    });
    await clonePhase(ctx);
    expect(progress).toEqual(['Downloading acme/api']);

    const dir = repoDir(ctx, 'acme/api');
    expect(dir).toBe(`${t.dir}/work/repos/acme/api`);
    expect(
      (await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir })).trim(),
    ).toBe('gx/run_abc');
    expect((await git(['rev-parse', 'HEAD'], { cwd: dir })).trim()).toBe(base);
    expect((await git(['status', '--porcelain'], { cwd: dir })).trim()).toBe(
      '',
    );
    expect(events).toEqual([{ type: 'clone_done', runRepoId: repo.runRepoId }]);
    // The token isn't kept in the clone's config.
    expect(
      await git(['config', '--get', 'remote.origin.url'], { cwd: dir }),
    ).not.toContain(TOKEN);
  });

  it('reports an infrastructure error and throws when the clone fails', async () => {
    const repo = repoConfig({ fullName: 'acme/missing' });
    const { ctx, events } = testContext({
      workdir: `${t.dir}/work`,
      repos: [repo],
      gitUrl: server.url,
      token: TOKEN,
    });
    await expect(clonePhase(ctx)).rejects.toThrow(
      "Couldn't clone acme/missing.",
    );
    expect(events).toEqual([
      {
        type: 'error',
        kind: 'ours',
        step: 'clone',
        cause: "Couldn't clone acme/missing.",
        detail: expect.stringContaining('not found'),
      },
    ]);
  });

  it('does nothing when restoring from a checkpoint', async () => {
    const { ctx, events } = testContext({
      workdir: `${t.dir}/work`,
      repos: [repoConfig()],
      restore: { checkpointUrl: 'http://x', mergedEngineTaskIds: [] },
    });
    await clonePhase(ctx);
    expect(events).toEqual([]);
  });
});
