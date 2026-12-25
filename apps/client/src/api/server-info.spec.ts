import {
  GITHUB,
  gitHostText,
  pullRequestUrl,
  setGitHost,
} from '@graph-execution-cloud/contracts';
import { loadServerInfo, ownModel } from './server-info';

afterEach(() => {
  setGitHost(GITHUB);
  vi.unstubAllGlobals();
});

it('names the server’s git host and links to it', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      google: false,
      github: true,
      gitHost: { kind: 'gitlab', url: 'https://git.corp' },
      ownModel: 'local-model',
    }),
  );
  await loadServerInfo();
  expect(gitHostText('Connect GitHub')).toBe('Connect GitLab');
  expect(pullRequestUrl('team/tools/api', 3)).toBe(
    'https://git.corp/team/tools/api/-/merge_requests/3',
  );
  expect(ownModel()).toBe('local-model');
});

it('stays with GitHub when the server doesn’t answer', async () => {
  vi.stubGlobal('fetch', async () => Promise.reject(new TypeError('offline')));
  await loadServerInfo();
  expect(gitHostText('Connect GitHub')).toBe('Connect GitHub');
});
