import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, gitIdentityEnv, GIT_EMAIL } from './git.js';
import { bareRepo, startGitServer, tempDir } from './test/helpers.js';

describe('git', () => {
  it('sends the run token to the git server only with network: true', async () => {
    const t = tempDir();
    const server = await startGitServer(t.dir, 'gxr_secret_token_123');
    try {
      await bareRepo(t.dir, 'acme/api', { 'README.md': '# hi\n' });
      const url = `${server.url}/acme/api.git`;
      await git(['clone', '--quiet', url, `${t.dir}/ok`], {
        network: true,
        token: 'gxr_secret_token_123',
      });
      expect(
        await git(['log', '--format=%s'], { cwd: `${t.dir}/ok` }),
      ).toContain('Initial commit');

      const err = await git(['clone', '--quiet', url, `${t.dir}/no`], {
        token: 'gxr_secret_token_123',
      }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/git clone failed/);
    } finally {
      await server.close();
      t.cleanup();
    }
  });

  it('hides the token and secrets in the error', async () => {
    const t = tempDir();
    try {
      const err = await git(
        ['checkout', 'gxr_hidden_token_xyz', 'stripe-value-123'],
        {
          cwd: t.dir,
          token: 'gxr_hidden_token_xyz',
          secrets: ['stripe-value-123'],
        },
      ).catch((e) => e);
      expect(err.message).not.toContain('gxr_hidden_token_xyz');
      expect(err.message).not.toContain('stripe-value-123');
    } finally {
      t.cleanup();
    }
  });
});

describe('gitIdentityEnv', () => {
  it('commits as gx Cloud with no git config, and keeps an identity already set', () => {
    const home = mkdtempSync(join(tmpdir(), 'gx-nohome-'));
    const repo = mkdtempSync(join(tmpdir(), 'gx-noident-'));
    const base = {
      PATH: process.env.PATH!,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(home, 'none'),
    };
    const run = (env: NodeJS.ProcessEnv, ...args: string[]) =>
      execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    run(base, 'init', '-q');
    const env = { ...base, ...gitIdentityEnv(base) };
    run(
      env,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'x',
    );
    expect(run(env, 'log', '-1', '--format=%ae %ce').trim()).toBe(
      `${GIT_EMAIL} ${GIT_EMAIL}`,
    );

    expect(
      gitIdentityEnv({ GIT_AUTHOR_NAME: 'Ana', GIT_AUTHOR_EMAIL: 'ana@x.dev' }),
    ).toEqual({
      GIT_COMMITTER_NAME: 'gx Cloud',
      GIT_COMMITTER_EMAIL: GIT_EMAIL,
    });
  });
});
