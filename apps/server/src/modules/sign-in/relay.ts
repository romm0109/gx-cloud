import type { Db } from '@graph-execution-cloud/db';
import type { PgListener } from '../../lib/listener.js';
import { pgNotify } from '../../lib/notify-pg.js';

/**
 * Wakes the API instance holding the runner's command long poll when a Claude sign-in code was
 * pasted on another instance, and passes the runner's answer back (PRD §8.3, R4.1). The code
 * itself is stored encrypted in `sign_in_codes` (`codes.ts`), deleted when the runner takes it,
 * or after 10 minutes; the `NOTIFY` carries only the run and delivery ids. Codes are never logged.
 */

export const SIGN_IN_CODES_CHANNEL = 'sign_in_codes';
export const SIGN_IN_CODE_ACKS_CHANNEL = 'sign_in_code_acks';

export interface SignInDelivery {
  code: string;
  deliveryId: string;
}

export interface SignInAck {
  ok: boolean;
  message?: string;
}

export interface SignInRelay {
  /** Called by the long poll handler while it waits: `onCode` runs when a code is stored for the run. */
  subscribe(runId: string, onCode: () => void): () => void;
  /** Wakes the run's long poll once its code is in `sign_in_codes`. Call `ready()` and `waitForAck` first so the ack isn't missed. */
  publish(runId: string, deliveryId: string): Promise<void>;
  /** Publishes the runner's ack so the waiting MCP call can return. */
  ack(runId: string, deliveryId: string, result: SignInAck): Promise<void>;
  /** Used by `submitSignInCode`: waits for the ack, up to `timeoutMs`. Null when none came. */
  waitForAck(
    runId: string,
    deliveryId: string,
    timeoutMs: number,
  ): Promise<SignInAck | null>;
  /** Resolves once this instance listens on both channels. */
  ready(): Promise<void>;
}

const isString = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0;

export function createSignInRelay(listener: PgListener, db: Db): SignInRelay {
  const subscribers = new Map<string, Array<() => void>>();
  const ackWaiters = new Map<
    string,
    { runId: string; resolve(a: SignInAck): void }
  >();
  let started = false;

  const onCode = (p: { runId?: unknown } | null) => {
    if (!p || !isString(p.runId)) return;
    // The newest poll reads it: an older one of the same run is about to be dropped.
    const subs = subscribers.get(p.runId);
    subs?.[subs.length - 1]?.();
  };

  const onAck = (
    p: {
      runId?: unknown;
      deliveryId?: unknown;
      ok?: unknown;
      message?: unknown;
    } | null,
  ) => {
    if (
      !p ||
      !isString(p.runId) ||
      !isString(p.deliveryId) ||
      typeof p.ok !== 'boolean'
    )
      return;
    const waiter = ackWaiters.get(p.deliveryId);
    if (!waiter || waiter.runId !== p.runId) return;
    ackWaiters.delete(p.deliveryId);
    waiter.resolve(
      isString(p.message) ? { ok: p.ok, message: p.message } : { ok: p.ok },
    );
  };

  const start = () => {
    if (started) return;
    started = true;
    listener.on('sign_in_codes', onCode);
    listener.on('sign_in_code_acks', onAck);
  };

  return {
    subscribe(runId, fn) {
      start();
      subscribers.set(runId, [...(subscribers.get(runId) ?? []), fn]);
      return () => {
        const left = (subscribers.get(runId) ?? []).filter((f) => f !== fn);
        if (left.length > 0) subscribers.set(runId, left);
        else subscribers.delete(runId);
      };
    },
    async publish(runId, deliveryId) {
      await pgNotify(db, SIGN_IN_CODES_CHANNEL, { runId, deliveryId });
    },
    async ack(runId, deliveryId, result) {
      await pgNotify(db, SIGN_IN_CODE_ACKS_CHANNEL, {
        runId,
        deliveryId,
        ok: result.ok,
        ...(result.message ? { message: result.message.slice(0, 500) } : {}),
      });
    },
    waitForAck(runId, deliveryId, timeoutMs) {
      start();
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          ackWaiters.delete(deliveryId);
          resolve(null);
        }, timeoutMs);
        ackWaiters.set(deliveryId, {
          runId,
          resolve: (a) => {
            clearTimeout(timer);
            resolve(a);
          },
        });
      });
    },
    async ready() {
      start();
      await listener.ready();
    },
  };
}
