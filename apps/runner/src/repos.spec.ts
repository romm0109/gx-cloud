import { repoDir } from './repos.js';

const dir = (name: string) => repoDir({ workdir: '/w' }, name);

it('is always two folders deep, also for a GitLab project in nested groups', () => {
  expect(dir('acme/api')).toBe('/w/repos/acme/api');
  expect(dir('team/tools/api')).toBe('/w/repos/team~tools/api');
});

it('refuses names that would leave the folder', () => {
  for (const bad of ['api', 'a//b', '../b', 'a/..', 'a/../b', '/a'])
    expect(() => dir(bad)).toThrow('Invalid repo name');
});
