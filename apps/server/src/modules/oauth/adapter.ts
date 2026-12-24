import { oidcPayloads, type Db } from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import type {
  Adapter,
  AdapterConstructor,
  AdapterPayload,
} from 'oidc-provider';
import type { Clock } from '../../lib/clock.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Row = typeof oidcPayloads.$inferSelect;
type Column = 'id' | 'uid' | 'userCode';

/**
 * The `oidc-provider` adapter over `oidc_payloads`. The library creates one instance per model
 * (`Client`, `Grant`, `AccessToken`, …); every row is keyed by `(model, id)`.
 */
export function createAdapterClass(db: Db, clock: Clock): AdapterConstructor {
  return class DrizzleAdapter implements Adapter {
    constructor(private readonly model: string) {}

    async upsert(
      id: string,
      payload: AdapterPayload,
      expiresIn?: number,
    ): Promise<void> {
      const now = clock.now();
      const accountId = payload.accountId;
      const values = {
        payload,
        grantId: payload.grantId ?? null,
        uid: payload.uid ?? null,
        userCode: payload.userCode ?? null,
        userId:
          typeof accountId === 'string' && UUID_RE.test(accountId)
            ? accountId
            : null,
        expiresAt: expiresIn
          ? new Date(now.getTime() + expiresIn * 1000)
          : null,
      };
      await db
        .insert(oidcPayloads)
        .values({ model: this.model, id, ...values, createdAt: now })
        .onConflictDoUpdate({
          target: [oidcPayloads.model, oidcPayloads.id],
          set: values,
        });
    }

    find(id: string): Promise<AdapterPayload | undefined> {
      return this.findBy('id', id);
    }

    findByUid(uid: string): Promise<AdapterPayload | undefined> {
      return this.findBy('uid', uid);
    }

    findByUserCode(userCode: string): Promise<AdapterPayload | undefined> {
      return this.findBy('userCode', userCode);
    }

    async consume(id: string): Promise<void> {
      await db
        .update(oidcPayloads)
        .set({ consumedAt: clock.now() })
        .where(this.where('id', id));
    }

    async destroy(id: string): Promise<void> {
      await db.delete(oidcPayloads).where(this.where('id', id));
    }

    async revokeByGrantId(grantId: string): Promise<void> {
      await db
        .delete(oidcPayloads)
        .where(
          and(
            eq(oidcPayloads.model, this.model),
            eq(oidcPayloads.grantId, grantId),
          ),
        );
    }

    private where(column: Column, value: string) {
      return and(
        eq(oidcPayloads.model, this.model),
        eq(oidcPayloads[column], value),
      );
    }

    private async findBy(
      column: Column,
      value: string,
    ): Promise<AdapterPayload | undefined> {
      const [row] = await db
        .select()
        .from(oidcPayloads)
        .where(this.where(column, value))
        .limit(1);
      return toPayload(row, clock.now());
    }
  };
}

function toPayload(
  row: Row | undefined,
  now: Date,
): AdapterPayload | undefined {
  if (!row) return undefined;
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime())
    return undefined;
  const payload = row.payload as AdapterPayload;
  if (!row.consumedAt) return payload;
  return {
    ...payload,
    consumed: Math.floor(row.consumedAt.getTime() / 1000),
  };
}
