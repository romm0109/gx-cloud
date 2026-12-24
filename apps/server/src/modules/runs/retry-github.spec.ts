import { githubConnections, runs } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { PLAN_LIMITS } from '../usage/limits.js';
import { getRunStatusForAgent } from './service.js';

let deps: TestDeps;
let app: FastifyInstance;
let n = 18_300;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await deps?.close();
});

beforeEach(() => deps.clock.set(TEST_START_TIME));

/**
 * A user with GitHub connected and a run that waits for GitHub because we lost access to its repo
 * (`repo_access_lost`, the repo deleted on the fake GitHub). Nothing is left to publish.
 */
async function setup(held = true) {
  const id = ++n;
  const gh = { id, login: `octo-retry-${id}`, token: `gho_retry_${id}_abcdefghij` };
  deps.fakes.github.addUser(gh);
  const repo = await deps.fakes.github.addRepo({
    owner: `acme-retry-${id}`,
    name: 'api',
    access: { [gh.login]: 'push' },
  });
  const { cookie, userId } = await signUpAndLogIn(app, deps);
  const enc = deps.crypto.encrypt(gh.token);
  await deps.db.insert(githubConnections).values({
    userId,
    githubUserId: gh.id,
    githubLogin: gh.login,
    ciphertext: enc.ciphertext,
    encryptionKeyVersion: enc.keyVersion,
    scopes: ['repo', 'read:org'],
  });
  const [run] = await deps.db
    .insert(runs)
    .values({
      userId,
      title: 'Retry run',
      prdText: '# Retry run\n',
      accessMode: 'api_key',
      autonomy: 'ask',
      taskApproval: false,
      strongModel: 'claude-opus-5-5',
      lightModel: 'claude-sonnet-5-5',
      limits: PLAN_LIMITS.free,
      ...(held
        ? {
            status: 'waiting_for_github' as const,
            githubBlockedAt: TEST_START_TIME,
            githubHoldUntil: new Date(TEST_START_TIME.getTime() + 7 * 24 * 3600_000),
            githubHoldReason: 'repo_access_lost' as const,
            githubHoldRepo: repo.fullName,
          }
        : { status: 'running' as const }),
    })
    .returning();
  if (held) deps.fakes.github.deleteRepo(repo.fullName);
  return { cookie, userId, repo: repo.fullName, run: run!, apiId: toApiId('run', run!.id) };
}

const retry = (apiId: string, cookie: string) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/runs/${apiId}/retry-github`,
    headers: { cookie },
  });

const runRow = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;

describe('POST /api/v1/runs/:runId/retry-github (R4.5)', () => {
  it('answers 401 without a session and 404 for another user’s run', async () => {
    const s = await setup();
    const other = await setup(false);
    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/runs/${s.apiId}/retry-github` }))
        .statusCode,
    ).toBe(401);
    const res = await retry(s.apiId, other.cookie);
    expect(res.statusCode).toBe(404);
    expect((await runRow(s.run.id)).githubHoldReason).toBe('repo_access_lost');
  });

  it('409 repo_access_lost while the repo is gone or can’t be pushed to; nothing changes', async () => {
    const s = await setup();
    const before = await runRow(s.run.id);
    const gone = await retry(s.apiId, s.cookie);
    expect(gone.statusCode).toBe(409);
    expect(gone.json().error).toMatchObject({
      code: 'repo_access_lost',
      message: `We lost access to ${s.repo}. Restore access within 7 days to get your PRs.`,
    });
    deps.fakes.github.restoreRepo(s.repo);
    deps.fakes.github.setPushAccess(s.repo, false);
    expect((await retry(s.apiId, s.cookie)).statusCode).toBe(409);
    expect(await runRow(s.run.id)).toEqual(before);
  });

  it('get_run_status tells the coding agent to restore the access and choose Try again, not to reconnect GitHub', async () => {
    const s = await setup();
    const { message } = await getRunStatusForAgent(deps, s.userId, s.apiId);
    expect(message).toContain(`We lost access to ${s.repo} on GitHub`);
    expect(message).toContain(`by ${s.run.githubHoldUntil!.toISOString()}`);
    expect(message).toContain(`choose Try again at ${deps.config.APP_URL}/runs/${s.apiId}`);
    expect(message).not.toContain('reconnect GitHub in Settings; the PRs then open');
  });

  it('200 once access is back: the run leaves the hold and the reason is cleared', async () => {
    const s = await setup();
    deps.fakes.github.restoreRepo(s.repo);
    const res = await retry(s.apiId, s.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().run.id).toBe(s.apiId);
    expect(res.json().run.publishing).toMatchObject({ blocked: false, reason: null, repo: null });
    const run = await runRow(s.run.id);
    expect(run.status).not.toBe('waiting_for_github');
    expect(run).toMatchObject({ githubHoldReason: null, githubHoldRepo: null, githubBlockedAt: null });
  });

  it('is a no-op on a run that isn’t held, returning the run', async () => {
    const s = await setup(false);
    const before = await runRow(s.run.id);
    const res = await retry(s.apiId, s.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().run.status).toBe('running');
    expect(await runRow(s.run.id)).toEqual(before);
  });
});
