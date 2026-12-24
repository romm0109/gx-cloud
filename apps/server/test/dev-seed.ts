import type { FakeGitHub } from '@graph-execution-cloud/testing';

export const DEV_GITHUB_USER = {
  id: 1001,
  login: 'octo-dev',
  token: 'gho_dev_token',
} as const;

function nodeProject(name: string): Record<string, string> {
  return {
    'README.md': `# ${name}\n\nA small project served by the fake GitHub.\n`,
    'package.json': `${JSON.stringify(
      {
        name,
        version: '0.0.1',
        private: true,
        scripts: { build: 'echo ok', lint: 'echo ok', test: 'echo ok' },
      },
      null,
      2,
    )}\n`,
    'src/index.js': `export const name = ${JSON.stringify(name)};\n`,
  };
}

/** Seeds user `octo-dev` with push access to `acme/api` and `acme/web`. */
export async function seedFakeGitHub(fake: FakeGitHub): Promise<void> {
  fake.addUser({ ...DEV_GITHUB_USER });
  fake.addOrg({ login: 'acme' });
  await fake.addRepo({
    owner: 'acme',
    name: 'api',
    access: { 'octo-dev': 'push' },
    files: {
      ...nodeProject('api'),
      'REVIEW.md': [
        '# Review conventions',
        '',
        '- Keep pull requests small and focused.',
        '- Every behaviour change needs a test.',
        '- Flag any change to public API types.',
        '',
      ].join('\n'),
    },
  });
  await fake.addRepo({
    owner: 'acme',
    name: 'web',
    access: { 'octo-dev': 'push' },
    files: nodeProject('web'),
  });
}
