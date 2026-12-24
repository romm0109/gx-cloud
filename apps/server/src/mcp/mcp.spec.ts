import { randomUUID } from 'node:crypto';
import { apiKeys, runs, users } from '@graph-execution-cloud/db';
import { fromApiId, toApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  mcpListTools,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../test/helpers.js';
import { seedRun } from '../../test/runs.js';
import { seedGrant, seedHours } from '../../test/usage.js';
import { addGrant } from '../modules/usage/balance.js';
import { getRunStatusForAgent } from '../modules/runs/service.js';
import { buildApp } from '../app.js';
import { AppError } from '../lib/errors.js';
import { runTool } from './server.js';
import { defineTool, type ToolContext } from './tool.js';

let deps: TestDeps;
let app: FastifyInstance;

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

const DAY = 24 * 3600 * 1000;
const HOUR = 3600 * 1000;
const lastUsed = async (keyId: string) => {
  const [row] = await deps.db
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.id, fromApiId('key', keyId)));
  return row!.lastUsedAt?.toISOString() ?? null;
};

describe('POST /mcp', () => {
  it('whoami says the trial hours and that they are a free trial', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps, { grantHours: 0 });
    const { key } = await createApiKey(app, cookie);
    await deps.db.transaction((tx) =>
      addGrant(tx, userId, { kind: 'trial', ms: 10 * HOUR }, deps.clock.now()),
    );
    const res = await mcpCall(app, key, 'whoami', {});
    expect(res.result.structuredContent).toMatchObject({
      plan: 'free',
      planSummary: '10 h of working time left · 3 runs at once (free trial)',
      hours: { leftMs: 10 * HOUR, grantedMs: 10 * HOUR, usedMs: 0 },
    });
    expect(res.result.structuredContent).not.toHaveProperty('hoursToday');
  });

  it('refuses a NUL character anywhere in the arguments as a tool error', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { key } = await createApiKey(app, cookie);
    const res = await mcpCall(app, key, 'answer_questions', {
      runId: toApiId('run', randomUUID()),
      answers: [{ questionId: toApiId('q', randomUUID()), text: 'yes\0' }],
    });
    expect(res.error).toMatchObject({
      code: 'invalid_request',
      message:
        'answers.0.text contains a NUL character (\\u0000). Remove it and try again.',
    });
  });

  it('whoami with no GitHub and no hours says to connect GitHub', async () => {
    const { cookie } = await signUpAndLogIn(app, deps, { grantHours: 0 });
    const { key } = await createApiKey(app, cookie);
    const res = await mcpCall(app, key, 'whoami', {});
    expect(res.result.structuredContent).toMatchObject({
      planSummary: 'Connect GitHub to get 10 free working hours · 3 runs at once',
      hours: { leftMs: 0, grantedMs: 0, usedMs: 0 },
    });
  });

  it('whoami with admin-only grants has no free-trial note', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps, { grantHours: 0 });
    const { key } = await createApiKey(app, cookie);
    await deps.db.transaction((tx) =>
      addGrant(tx, userId, { kind: 'admin', ms: 5 * HOUR, reason: 'Pilot' }, deps.clock.now()),
    );
    const res = await mcpCall(app, key, 'whoami', {});
    expect(res.result.structuredContent).toMatchObject({
      planSummary: '5 h of working time left · 3 runs at once',
      hours: { leftMs: 5 * HOUR },
    });
  });

  it('whoami never shows the Internal plan\'s hours in its summary', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const { key } = await createApiKey(app, cookie);
    await deps.db.update(users).set({ plan: 'internal' }).where(eq(users.id, userId));
    const res = await mcpCall(app, key, 'whoami', {});
    expect(res.result.structuredContent).toMatchObject({
      planSummary: 'Internal · 5 runs at once',
      hours: null,
    });
  });

  it('whoami returns the account and updates last_used_at at most once a minute', async () => {
    const { cookie, userId, email } = await signUpAndLogIn(app, deps);
    const { key, apiKey } = await createApiKey(app, cookie);

    const res = await mcpCall(app, key, 'whoami', {});
    expect(res.status).toBe(200);
    expect(res.error).toBeUndefined();
    expect(res.result.structuredContent).toEqual({
      userId: toApiId('usr', userId),
      email,
      emailVerified: true,
      plan: 'free',
      planLabel: 'Free',
      planSummary: '1000 h of working time left · 3 runs at once',
      limits: {
        activeRuns: 3,
        reposPerRun: 7,
        agentsAtOnce: 3,
        answerWindowMinutes: 180,
      },
      hours: { leftMs: 1000 * HOUR, grantedMs: 1000 * HOUR, usedMs: 0 },
      defaultProvider: 'claude',
      providers: { claude: { hasKey: false }, codex: { hasKey: false } },
    });
    expect(JSON.parse(res.result.content[0].text)).toEqual(
      res.result.structuredContent,
    );
    expect(await lastUsed(apiKey.id)).toBe(TEST_START_TIME.toISOString());

    deps.clock.advance(30_000);
    await mcpCall(app, key, 'whoami', {});
    expect(await lastUsed(apiKey.id)).toBe(TEST_START_TIME.toISOString());

    deps.clock.advance(90_000);
    await mcpCall(app, key, 'whoami', {});
    expect(await lastUsed(apiKey.id)).toBe(
      new Date(TEST_START_TIME.getTime() + 120_000).toISOString(),
    );
  });

  it('whoami shows the default provider and which providers have a valid key', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const { key } = await createApiKey(app, cookie);
    const put = (provider: string, apiKey: string) =>
      app.inject({
        method: 'PUT',
        url: `/api/v1/credentials/${provider}`,
        headers: { cookie },
        payload: { apiKey },
      });
    expect(
      (await put('openai', 'sk-valid-dev-0000000000000000')).statusCode,
    ).toBe(200);
    await deps.db
      .update(users)
      .set({ defaultProvider: 'codex' })
      .where(eq(users.id, userId));
    const expected = (claude: boolean, provider: string) => ({
      defaultProvider: provider,
      providers: { claude: { hasKey: claude }, codex: { hasKey: true } },
    });

    // FEATURE_CODEX is off in tests: a saved Codex default gives claude.
    const res = await mcpCall(app, key, 'whoami', {});
    expect(res.result.structuredContent).toMatchObject(expected(false, 'claude'));

    expect(
      (await put('anthropic', 'sk-ant-valid-api03-AbCdEfGhIjKlMnOp_a9F2'))
        .statusCode,
    ).toBe(200);
    const codexDeps = { ...deps, config: { ...deps.config, FEATURE_CODEX: true } };
    const codexApp = await buildApp(codexDeps);
    try {
      await codexApp.ready();
      const res2 = await mcpCall(codexApp, key, 'whoami', {});
      expect(res2.result.structuredContent).toMatchObject(expected(true, 'codex'));
    } finally {
      await codexApp.close();
    }
  });

  it('lists the tools, including whoami', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { key } = await createApiKey(app, cookie);
    const res = await mcpListTools(app, key);
    expect(res.status).toBe(200);
    const whoami = res.result.tools.find(
      (t: { name: string }) => t.name === 'whoami',
    );
    expect(whoami.description).toBe(
      'Check that gx Cloud is connected and see which account this API key belongs to, its plan and the plan’s limits.',
    );
    expect(whoami.inputSchema.type).toBe('object');
    const status = res.result.tools.find(
      (t: { name: string }) => t.name === 'get_run_status',
    );
    expect(status.description).toContain('`slices` is null otherwise');
  });

  it('lists start_run with the optional slicePrs and prSize', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { key } = await createApiKey(app, cookie);
    const res = await mcpListTools(app, key);
    const start = res.result.tools.find(
      (t: { name: string }) => t.name === 'start_run',
    );
    expect(start.description).toContain('`slicePrs`');
    expect(start.description).toContain('`prSize`');
    expect(start.description).toContain('only when the user asks');
    expect(start.description).toContain(
      "splits the work into stacked pull requests per the user's settings",
    );
    expect(start.inputSchema.properties).toHaveProperty('slicePrs');
    expect(start.inputSchema.properties).toHaveProperty('prSize');
  });

  it('lists start_run with acceptLowHours and tells the agent to ask the user on low_hours', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { key } = await createApiKey(app, cookie);
    const res = await mcpListTools(app, key);
    const start = res.result.tools.find(
      (t: { name: string }) => t.name === 'start_run',
    );
    expect(start.inputSchema.properties.acceptLowHours).toMatchObject({
      type: 'boolean',
    });
    expect(start.description).toContain(
      'With under 1 hour of working time left it fails with `low_hours`',
    );
    expect(start.description).toContain('`acceptLowHours: true`');
  });

  it('lists resume_run with acceptLowHours and the start limits it can fail with', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { key } = await createApiKey(app, cookie);
    const res = await mcpListTools(app, key);
    const resume = res.result.tools.find(
      (t: { name: string }) => t.name === 'resume_run',
    );
    expect(resume.inputSchema.properties.acceptLowHours).toMatchObject({
      type: 'boolean',
    });
    expect(resume.inputSchema.required).toEqual(['runId']);
    expect(resume.description).toContain('`active_run_limit`');
    expect(resume.description).toContain('`no_hours`');
    expect(resume.description).toContain(
      'call resume_run again with `acceptLowHours: true`',
    );
  });

  it('whoami reports the hour balance, not a daily budget', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const { key } = await createApiKey(app, cookie);
    const { run } = await seedRun(deps);
    await deps.db.update(runs).set({ userId }).where(eq(runs.id, run.id));
    await seedGrant(deps, userId, 10 * HOUR);
    await seedHours(deps, { userId, id: run.id }, 3 * HOUR);
    const res = await mcpCall(app, key, 'whoami', {});
    expect(res.result.structuredContent.hours).toEqual({
      leftMs: 7 * HOUR,
      grantedMs: 10 * HOUR,
      usedMs: 3 * HOUR,
    });
  });

  it('get_run_status gives the compute limit as the balance left plus what the run used', async () => {
    const seeded = await seedRun(deps);
    await seedGrant(deps, seeded.user.id, 10 * HOUR);
    await deps.db
      .update(runs)
      .set({ computeUsedMs: 2 * HOUR })
      .where(eq(runs.id, seeded.run.id));
    await seedHours(deps, { userId: seeded.user.id, id: seeded.run.id }, 2 * HOUR);
    const status = await getRunStatusForAgent(
      deps,
      seeded.user.id,
      toApiId('run', seeded.run.id),
    );
    expect(status.compute).toMatchObject({ usedMs: 2 * HOUR, limitMs: 10 * HOUR });
  });

  it("get_run_status answers with the run's own slicePrs and prSize", async () => {
    const seeded = await seedRun(deps);
    await deps.db
      .update(runs)
      .set({ slicePrs: false, prSize: 'bigger' })
      .where(eq(runs.id, seeded.run.id));
    const status = await getRunStatusForAgent(
      deps,
      seeded.user.id,
      toApiId('run', seeded.run.id),
    );
    expect(status).toMatchObject({ slicePrs: false, prSize: 'bigger' });
  });

  it('lists exactly the 9 tools', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { key } = await createApiKey(app, cookie);
    const res = await mcpListTools(app, key);
    const names = res.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(
      [
        'whoami',
        'start_run',
        'get_run_status',
        'list_runs',
        'answer_questions',
        'submit_sign_in_code',
        'cancel_run',
        'resume_run',
        'get_run_metrics',
      ].sort(),
    );
    const cancel = res.result.tools.find((t: { name: string }) => t.name === 'cancel_run');
    expect(cancel.description).toBe(
      'Cancel a run. Finished work is published (a draft PR for unfinished work) and the run ends Cancelled. ' +
        'A cancelled run can be resumed for 7 days with resume_run.',
    );
  });

  it('refuses an expired key with 401 api_key_expired and the date', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { key } = await createApiKey(app, cookie, {
      name: 'short',
      expiresIn: '30d',
    });
    deps.clock.advance(31 * DAY);
    const res = await mcpCall(app, key, 'whoami');
    expect(res.status).toBe(401);
    expect(res.error).toEqual({
      code: 'api_key_expired',
      message:
        'This API key expired on 19 Dec 2026, create a new one in Settings.',
    });
  });

  it('refuses a missing, malformed or unknown key with 401 invalid_api_key and WWW-Authenticate', async () => {
    for (const authorization of [
      undefined,
      'Basic gx_abc',
      `Bearer gx_${'a'.repeat(43)}`,
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          ...(authorization ? { authorization } : {}),
        },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers['www-authenticate']).toBe(
        'Bearer resource_metadata="http://api.test/.well-known/oauth-protected-resource"',
      );
      expect(res.json().error.code).toBe('invalid_api_key');
      expect(res.json().error.message).toContain('Settings › API keys');
    }
    expect((await mcpCall(app, null, 'whoami')).error?.code).toBe(
      'invalid_api_key',
    );
  });

  it('treats a bearer without the gx_ prefix as an OAuth token (401 invalid_token)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        authorization: 'Bearer nope',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toBe(
      'Bearer resource_metadata="http://api.test/.well-known/oauth-protected-resource", error="invalid_token"',
    );
    expect(res.json().error.code).toBe('invalid_token');
  });

  it('refuses a suspended account with 403 account_suspended', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const { key } = await createApiKey(app, cookie);
    await deps.db
      .update(users)
      .set({ suspendedAt: deps.clock.now() })
      .where(eq(users.id, userId));
    const res = await mcpCall(app, key, 'whoami');
    expect(res.status).toBe(403);
    expect(res.error?.code).toBe('account_suspended');
  });

  it('answers an unknown tool with an error, not a crash', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const { key } = await createApiKey(app, cookie);
    const res = await mcpCall(app, key, 'no_such_tool');
    expect(res.status).toBe(200);
    expect(res.result.isError).toBe(true);
    expect(res.error?.message).toContain('no_such_tool');
  });

  it('answers GET and DELETE with 405 and Allow: POST', async () => {
    for (const method of ['GET', 'DELETE'] as const) {
      const res = await app.inject({ method, url: '/mcp' });
      expect(res.statusCode).toBe(405);
      expect(res.headers.allow).toBe('POST');
    }
  });
});

describe('runTool', () => {
  const ctx = () => ({ deps }) as unknown as ToolContext;
  const tool = (handler: () => Promise<unknown>) =>
    defineTool({
      name: 't',
      description: 'd',
      inputSchema: { a: z.string().optional() },
      handler,
    });

  it('turns an AppError into an isError result with code, message and details', async () => {
    const res = await runTool(
      tool(async () => {
        throw new AppError(
          409,
          'run_active',
          'Finish your current run first.',
          { runId: 'run_1' },
        );
      }),
      {},
      ctx(),
    );
    expect(res.isError).toBe(true);
    expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual({
      code: 'run_active',
      message: 'Finish your current run first.',
      details: { runId: 'run_1' },
    });
  });

  it('hides other errors behind internal_error', async () => {
    const res = await runTool(
      tool(async () => {
        throw new Error('secret db detail');
      }),
      {},
      ctx(),
    );
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toBe(
      '{"code":"internal_error","message":"Something went wrong on our side. Try again."}',
    );
  });
});
