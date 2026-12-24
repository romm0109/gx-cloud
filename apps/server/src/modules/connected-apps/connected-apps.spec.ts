import { oidcPayloads } from '@graph-execution-cloud/db';
import { eq, or } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  mcpCall,
  oauthConnect,
  oauthRefresh,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';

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

const list = (cookie?: string) =>
  app.inject({
    method: 'GET',
    url: '/api/v1/connected-apps',
    headers: cookie ? { cookie } : {},
  });
const disconnect = (id: string, cookie?: string) =>
  app.inject({
    method: 'DELETE',
    url: `/api/v1/connected-apps/${encodeURIComponent(id)}`,
    headers: cookie ? { cookie } : {},
  });

const NOT_FOUND = {
  error: {
    code: 'connected_app_not_found',
    message: "This app isn't connected anymore.",
  },
};

describe('Connected apps', () => {
  it('lists the connected app, then its last use', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const empty = await list(cookie);
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ items: [] });

    const conn = await oauthConnect(app, deps, {
      cookie,
      clientName: 'Claude',
    });
    const res = await list(cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      items: [
        {
          id: expect.any(String),
          clientName: 'Claude',
          clientUri: null,
          connectedAt: TEST_START_TIME.toISOString(),
          lastUsedAt: null,
        },
      ],
    });

    deps.clock.set(new Date(TEST_START_TIME.getTime() + 5 * 60_000));
    const call = await mcpCall(app, conn.accessToken, 'whoami');
    expect(call.status).toBe(200);
    expect(call.error).toBeUndefined();
    const [item] = (await list(cookie)).json().items;
    expect(item.lastUsedAt).toBe(deps.clock.now().toISOString());
  });

  it('sorts by last use, falling back to connection time, newest first', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const a = await oauthConnect(app, deps, { cookie, clientName: 'App A' });
    deps.clock.set(new Date(TEST_START_TIME.getTime() + 60_000));
    await oauthConnect(app, deps, { cookie, clientName: 'App B' });
    expect(
      (await list(cookie))
        .json()
        .items.map((i: { clientName: string }) => i.clientName),
    ).toEqual(['App B', 'App A']);
    deps.clock.set(new Date(TEST_START_TIME.getTime() + 120_000));
    await mcpCall(app, a.accessToken, 'whoami');
    expect(
      (await list(cookie))
        .json()
        .items.map((i: { clientName: string }) => i.clientName),
    ).toEqual(['App A', 'App B']);
  });

  it('disconnecting revokes the grant and its tokens at once', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const conn = await oauthConnect(app, deps, {
      cookie,
      clientName: 'Claude',
    });
    const [item] = (await list(cookie)).json().items;

    const res = await disconnect(item.id, cookie);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');

    const call = await mcpCall(app, conn.accessToken, 'whoami');
    expect(call.status).toBe(401);
    expect(call.error?.code).toBe('invalid_token');

    const refresh = await oauthRefresh(app, {
      clientId: conn.clientId,
      refreshToken: conn.refreshToken,
    });
    expect(refresh.status).toBe(400);
    expect(refresh.body.error).toBe('invalid_grant');

    expect((await list(cookie)).json()).toEqual({ items: [] });
    const left = await deps.db
      .select({ model: oidcPayloads.model })
      .from(oidcPayloads)
      .where(
        or(eq(oidcPayloads.grantId, item.id), eq(oidcPayloads.id, item.id)),
      );
    expect(left).toEqual([]);

    expect((await disconnect(item.id, cookie)).json()).toEqual(NOT_FOUND);
  });

  it("returns 404 for another user's app and an unknown id", async () => {
    const owner = await signUpAndLogIn(app, deps);
    const conn = await oauthConnect(app, deps, {
      cookie: owner.cookie,
      clientName: 'Claude',
    });
    const [item] = (await list(owner.cookie)).json().items;
    const other = await signUpAndLogIn(app, deps);

    const res = await disconnect(item.id, other.cookie);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual(NOT_FOUND);
    expect((await list(other.cookie)).json()).toEqual({ items: [] });

    const unknown = await disconnect('no-such-grant', owner.cookie);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual(NOT_FOUND);

    // The owner's app still works.
    expect((await mcpCall(app, conn.accessToken, 'whoami')).status).toBe(200);
    expect((await list(owner.cookie)).json().items).toHaveLength(1);
  });

  it('requires a session', async () => {
    const res = await list();
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('not_logged_in');
    const del = await disconnect('whatever');
    expect(del.statusCode).toBe(401);
    expect(del.json().error.code).toBe('not_logged_in');
  });
});
