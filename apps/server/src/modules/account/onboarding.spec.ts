import { githubConnections } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { vi } from 'vitest';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  oauthConnect,
  signUpAndLogIn,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';

let deps: TestDeps;
let app: FastifyInstance;
let n = 13000;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await deps?.close();
});

afterEach(() => vi.restoreAllMocks());

const get = (cookie?: string) =>
  app.inject({
    method: 'GET',
    url: '/api/v1/onboarding',
    headers: cookie ? { cookie } : {},
  });

/** Connects a fresh fake GitHub user to the gx user, who can push to `acme-<n>/api`. */
async function connectGitHub(userId: string) {
  const id = ++n;
  const gh = {
    id,
    login: `octo-${id}`,
    token: `gho_onboarding_${id}_abcdefghij`,
  };
  deps.fakes.github.addUser(gh);
  const owner = `acme-${id}`;
  await deps.fakes.github.addRepo({
    owner,
    name: 'api',
    access: { [gh.login]: 'push' },
  });
  const { ciphertext, keyVersion } = deps.crypto.encrypt(gh.token);
  await deps.db.insert(githubConnections).values({
    userId,
    githubUserId: gh.id,
    githubLogin: gh.login,
    ciphertext,
    encryptionKeyVersion: keyVersion,
    scopes: ['repo', 'read:org'],
  });
  return { owner, login: gh.login };
}

describe('GET /api/v1/onboarding', () => {
  it('needs a session', async () => {
    const res = await get();
    expect(res.statusCode).toBe(401);
  });

  it('ticks each step as the user completes it', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);

    let res = await get(cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      github: {
        connected: false,
        login: null,
        revoked: false,
        repos: [],
        repoCount: 0,
      },
      apiKeys: { count: 0 },
      agentConnected: false,
      claudeAccess: null,
      done: false,
    });

    const { owner, login } = await connectGitHub(userId);
    const selected = await app.inject({
      method: 'POST',
      url: '/api/v1/repos',
      headers: { cookie },
      payload: { fullName: `${owner}/api` },
    });
    expect(selected.statusCode).toBe(201);

    // From here on, nothing may reach GitHub.
    const githubCalls = vi.spyOn(globalThis, 'fetch');
    res = await get(cookie);
    expect(res.json()).toMatchObject({
      github: {
        connected: true,
        login,
        revoked: false,
        repos: [`${owner}/api`],
        repoCount: 1,
      },
      apiKeys: { count: 0 },
      done: false,
    });

    const { key } = await createApiKey(app, cookie);
    res = await get(cookie);
    // GitHub, a repo and a key: done, even before the agent has connected.
    expect(res.json()).toMatchObject({
      apiKeys: { count: 1 },
      agentConnected: false,
      done: true,
    });

    const whoami = await mcpCall(app, key, 'whoami', {});
    expect(whoami.error).toBeUndefined();
    res = await get(cookie);
    expect(res.json()).toMatchObject({
      agentConnected: true,
      claudeAccess: null,
      done: true,
    });
    expect(githubCalls).not.toHaveBeenCalled();

    const saved = await app.inject({
      method: 'PUT',
      url: '/api/v1/credentials/anthropic',
      headers: { cookie },
      payload: { apiKey: 'sk-ant-valid-api03-Onboarding_abcdefgh1' },
    });
    expect(saved.statusCode).toBe(200);
    res = await get(cookie);
    expect(res.json()).toMatchObject({ claudeAccess: 'api_key', done: true });
  });

  it('an agent connected through OAuth needs no key', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const { owner } = await connectGitHub(userId);
    await app.inject({
      method: 'POST',
      url: '/api/v1/repos',
      headers: { cookie },
      payload: { fullName: `${owner}/api` },
    });

    // Approved, but the agent hasn't called us yet.
    const { accessToken } = await oauthConnect(app, deps, { cookie });
    expect((await get(cookie)).json()).toMatchObject({
      agentConnected: false,
      done: false,
    });

    const whoami = await mcpCall(app, accessToken, 'whoami', {});
    expect(whoami.error).toBeUndefined();
    expect((await get(cookie)).json()).toMatchObject({
      apiKeys: { count: 0 },
      agentConnected: true,
      done: true,
    });
  });

  it('reports a revoked GitHub connection', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await connectGitHub(userId);
    await deps.db
      .update(githubConnections)
      .set({ status: 'revoked' })
      .where(eq(githubConnections.userId, userId));
    const res = await get(cookie);
    expect(res.json().github).toMatchObject({ connected: true, revoked: true });
  });

  it('shows the first 5 repos and counts them all', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const { owner, login } = await connectGitHub(userId);
    for (const name of ['f', 'b', 'e', 'a', 'c', 'd']) {
      await deps.fakes.github.addRepo({
        owner,
        name,
        access: { [login]: 'push' },
      });
      const r = await app.inject({
        method: 'POST',
        url: '/api/v1/repos',
        headers: { cookie },
        payload: { fullName: `${owner}/${name}` },
      });
      expect(r.statusCode).toBe(201);
    }
    const res = await get(cookie);
    expect(res.json().github).toMatchObject({
      repoCount: 6,
      repos: ['a', 'b', 'c', 'd', 'e'].map((x) => `${owner}/${x}`),
    });
  });
});
