import { githubConnections } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { createTestDeps, type TestDeps } from '../../../test/helpers.js';
import { seedRun } from '../../../test/runs.js';
import {
  gitBasicAuth,
  holdGitToken,
  packGitToken,
  unpackGitToken,
} from '../../lib/git-token.js';
import { githubUnavailable } from '../../providers/github/http.js';
import { GitHubTokenRevokedError } from '../../providers/github/types.js';
import { getGitHubToken, setTokenRefresher } from './service.js';
import { createTokenRefresher } from './token-refresh.js';

let deps: TestDeps;
let userId: string;
let refreshToken: ReturnType<typeof vi.fn<(t: string) => Promise<string>>>;
let n = 0;
const MIN = 60_000;

beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  setTokenRefresher(null);
  await deps?.close();
});

const make = (minutes: number) => {
  n++;
  return packGitToken({
    access: `a${n}`,
    refresh: `r${n}`,
    expiresAt: deps.clock.now().getTime() + minutes * MIN,
  });
};
const row = async () =>
  (
    await deps.db
      .select()
      .from(githubConnections)
      .where(eq(githubConnections.userId, userId))
  )[0]!;
async function store(token: string) {
  const { ciphertext, keyVersion } = deps.crypto.encrypt(token);
  await deps.db
    .update(githubConnections)
    .set({ ciphertext, encryptionKeyVersion: keyVersion })
    .where(eq(githubConnections.userId, userId));
}
const get = () => getGitHubToken(deps.db, userId, deps.crypto);

beforeEach(async () => {
  userId = (await seedRun(deps)).user.id;
  refreshToken = vi.fn(async () => make(120));
  const github = Object.assign(
    Object.create(deps.github) as typeof deps.github,
    { refreshToken },
  );
  setTokenRefresher(createTokenRefresher({ ...deps, github }));
});

it('leaves a token that still lasts, and GitHub’s, which has no end', async () => {
  const t = make(90);
  await store(t);
  expect(await get()).toBe(t);
  await store('gho_plain');
  expect(await get()).toBe('gho_plain');
  expect(refreshToken).not.toHaveBeenCalled();
});

it('replaces one that ends soon, once for calls at the same time, and stores the new one', async () => {
  const old = make(10);
  await store(old);
  const [a, b] = await Promise.all([get(), get()]);
  expect(a).toBe(b);
  expect(a).not.toBe(old);
  expect(refreshToken).toHaveBeenCalledTimes(1);
  const r = await row();
  expect(deps.crypto.decrypt(r.ciphertext, r.encryptionKeyVersion)).toBe(a);
  // Work that still holds the old token goes on with the new one.
  expect(Buffer.from(gitBasicAuth(old), 'base64').toString()).toBe(
    `oauth2:${unpackGitToken(a).access}`,
  );
});

it('waits for a running git transfer, unless the token is nearly over', async () => {
  const t = make(20);
  await store(t);
  const release = holdGitToken(t);
  expect(await get()).toBe(t);
  release();
  expect(await get()).not.toBe(t);
  const last = make(3);
  await store(last);
  holdGitToken(last);
  expect(await get()).not.toBe(last);
});

it('marks the connection revoked when GitLab refuses the refresh', async () => {
  await store(make(1));
  refreshToken.mockRejectedValue(new GitHubTokenRevokedError());
  await expect(get()).rejects.toMatchObject({ code: 'github_revoked' });
  expect((await row()).status).toBe('revoked');
});

it('keeps using the old token while GitLab doesn’t answer', async () => {
  const t = make(10);
  await store(t);
  refreshToken.mockRejectedValue(githubUnavailable(503));
  expect(await get()).toBe(t);
  expect((await row()).status).toBe('active');
});
