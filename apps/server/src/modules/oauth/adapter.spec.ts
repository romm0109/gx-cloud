import { oidcPayloads, users } from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { createAdapterClass } from './adapter.js';
import { cleanupOidcPayloads } from './jobs.js';

let deps: TestDeps;

beforeAll(async () => {
  deps = await createTestDeps();
});

afterAll(async () => {
  await deps?.close();
});

beforeEach(async () => {
  deps.clock.set(TEST_START_TIME);
  await deps.db.delete(oidcPayloads);
});

const newUser = async () => {
  const [u] = await deps.db
    .insert(users)
    .values({ email: `${uuidv7()}@example.com`, passwordHash: 'x' })
    .returning();
  return u!;
};

const row = async (model: string, id: string) => {
  const [r] = await deps.db
    .select()
    .from(oidcPayloads)
    .where(and(eq(oidcPayloads.model, model), eq(oidcPayloads.id, id)));
  return r;
};

describe('oidc adapter', () => {
  it('round-trips a payload and fills the indexed columns', async () => {
    const Adapter = createAdapterClass(deps.db, deps.clock);
    const user = await newUser();
    const tokens = new Adapter('AccessToken');
    const payload = {
      kind: 'AccessToken',
      jti: 'at1',
      grantId: 'g1',
      accountId: user.id,
      extra: { nested: [1, 2] },
    };
    await tokens.upsert('at1', payload, 60);

    expect(await tokens.find('at1')).toEqual(payload);
    // Models are separate key spaces.
    expect(await new Adapter('RefreshToken').find('at1')).toBeUndefined();

    const r = await row('AccessToken', 'at1');
    expect(r).toMatchObject({ grantId: 'g1', userId: user.id });
    expect(r!.expiresAt).toEqual(new Date(TEST_START_TIME.getTime() + 60_000));

    // An upsert replaces the row.
    await tokens.upsert('at1', { ...payload, jti: 'changed' }, 0);
    expect(await tokens.find('at1')).toMatchObject({ jti: 'changed' });
    expect((await row('AccessToken', 'at1'))!.expiresAt).toBeNull();
  });

  it('leaves user_id null when accountId is not a uuid', async () => {
    const Adapter = createAdapterClass(deps.db, deps.clock);
    await new Adapter('Session').upsert('s1', { accountId: 'someone' }, 60);
    expect((await row('Session', 's1'))!.userId).toBeNull();
  });

  it('hides a payload once it expires', async () => {
    const Adapter = createAdapterClass(deps.db, deps.clock);
    const codes = new Adapter('AuthorizationCode');
    await codes.upsert('c1', { kind: 'AuthorizationCode' }, 60);
    deps.clock.advance(59_000);
    expect(await codes.find('c1')).toBeDefined();
    deps.clock.advance(1_000);
    expect(await codes.find('c1')).toBeUndefined();
  });

  it('finds by uid and by user code', async () => {
    const Adapter = createAdapterClass(deps.db, deps.clock);
    const interactions = new Adapter('Interaction');
    await interactions.upsert('i1', { uid: 'u1', userCode: 'ABCD' }, 60);
    expect(await interactions.findByUid('u1')).toMatchObject({ uid: 'u1' });
    expect(await interactions.findByUserCode('ABCD')).toMatchObject({
      uid: 'u1',
    });
    expect(await interactions.findByUid('nope')).toBeUndefined();
    deps.clock.advance(61_000);
    expect(await interactions.findByUid('u1')).toBeUndefined();
    expect(await interactions.findByUserCode('ABCD')).toBeUndefined();
  });

  it('marks a payload consumed', async () => {
    const Adapter = createAdapterClass(deps.db, deps.clock);
    const codes = new Adapter('AuthorizationCode');
    await codes.upsert('c1', { kind: 'AuthorizationCode' }, 60);
    expect(await codes.find('c1')).not.toHaveProperty('consumed');
    deps.clock.advance(5_000);
    await codes.consume('c1');
    expect(await codes.find('c1')).toEqual({
      kind: 'AuthorizationCode',
      consumed: Math.floor(TEST_START_TIME.getTime() / 1000) + 5,
    });
  });

  it('destroys a row', async () => {
    const Adapter = createAdapterClass(deps.db, deps.clock);
    const clients = new Adapter('Client');
    await clients.upsert('cl1', { client_id: 'cl1' });
    await clients.destroy('cl1');
    expect(await clients.find('cl1')).toBeUndefined();
  });

  it('revokeByGrantId deletes only that grant’s rows of its model', async () => {
    const Adapter = createAdapterClass(deps.db, deps.clock);
    const access = new Adapter('AccessToken');
    const refresh = new Adapter('RefreshToken');
    await access.upsert('a1', { grantId: 'g1' }, 60);
    await access.upsert('a2', { grantId: 'g1' }, 60);
    await access.upsert('a3', { grantId: 'g2' }, 60);
    await refresh.upsert('r1', { grantId: 'g1' }, 60);

    await access.revokeByGrantId('g1');
    expect(await access.find('a1')).toBeUndefined();
    expect(await access.find('a2')).toBeUndefined();
    expect(await access.find('a3')).toBeDefined();
    expect(await refresh.find('r1')).toBeDefined();
  });

  it('deleting a user deletes their rows', async () => {
    const Adapter = createAdapterClass(deps.db, deps.clock);
    const user = await newUser();
    const other = await newUser();
    const grants = new Adapter('Grant');
    await grants.upsert('g1', { accountId: user.id }, 60);
    await grants.upsert('g2', { accountId: other.id }, 60);
    await deps.db.delete(users).where(eq(users.id, user.id));
    expect(await row('Grant', 'g1')).toBeUndefined();
    expect(await row('Grant', 'g2')).toBeDefined();
  });
});

describe('oidc_payloads cleanup', () => {
  it('deletes expired rows and keeps the others', async () => {
    const Adapter = createAdapterClass(deps.db, deps.clock);
    const a = new Adapter('AccessToken');
    await a.upsert('old', {}, 60);
    await a.upsert('new', {}, 3600);
    await new Adapter('Client').upsert('forever', {});
    deps.clock.advance(120_000);

    expect(await cleanupOidcPayloads(deps)).toBe(1);
    expect(await row('AccessToken', 'old')).toBeUndefined();
    expect(await row('AccessToken', 'new')).toBeDefined();
    expect(await row('Client', 'forever')).toBeDefined();
  });
});
