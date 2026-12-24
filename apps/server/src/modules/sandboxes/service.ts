import { randomBytes } from 'node:crypto';
import { runs, sandboxes, type Db, type Tx } from '@graph-execution-cloud/db';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { sha256 } from '../../lib/crypto.js';

/** Sandboxes: run tokens and the newest sandbox of a run (data model `sandboxes`). */

export type SandboxRow = typeof sandboxes.$inferSelect;
export type RunRow = typeof runs.$inferSelect;

export const RUN_TOKEN_PREFIX = 'gxr_';

/** A new run token: `gxr_` + 32 random bytes in base64url. Only its hash is stored. */
export function newRunToken(): string {
  return RUN_TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

export const AGENT_TOKEN_PREFIX = 'gxa_';

/**
 * A new agent token: `gxa_` + 32 random bytes in base64url. Only its hash is stored
 * (`sandboxes.agent_token_hash`). The sandbox's agents get it instead of the run token: it works
 * at the gateway's model routes and proxy, never at the runner API.
 */
export function newAgentToken(): string {
  return AGENT_TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

/** SHA-256 of a run or agent token, as stored in `sandboxes.run_token_hash` / `agent_token_hash`. */
export function hashToken(token: string): Buffer {
  return sha256(token);
}

/**
 * The newest sandbox (highest generation) of the run's `main` job, or undefined. A run has many
 * sandboxes (R4); the others are found by their token (`newestOfKind`) or their slice.
 */
export async function currentSandbox(
  tx: Tx | Db,
  runId: string,
): Promise<SandboxRow | undefined> {
  const [row] = await tx
    .select()
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'main')))
    .orderBy(desc(sandboxes.generation))
    .limit(1);
  return row;
}

/** The newest sandbox of the same job and slice as `sandbox` (it replaced the older ones). */
export async function newestOfKind(
  tx: Tx | Db,
  sandbox: Pick<SandboxRow, 'runId' | 'job' | 'sliceId'>,
): Promise<SandboxRow | undefined> {
  const [row] = await tx
    .select()
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, sandbox.runId),
        eq(sandboxes.job, sandbox.job),
        sandbox.sliceId
          ? eq(sandboxes.sliceId, sandbox.sliceId)
          : isNull(sandboxes.sliceId),
      ),
    )
    .orderBy(desc(sandboxes.generation))
    .limit(1);
  return row;
}

/** The run's sandboxes that aren't `lost` or `destroyed`, oldest first. */
export async function liveSandboxes(
  tx: Tx | Db,
  runId: string,
): Promise<SandboxRow[]> {
  const rows = await tx
    .select()
    .from(sandboxes)
    .where(eq(sandboxes.runId, runId))
    .orderBy(sandboxes.createdAt);
  return rows.filter((r) => r.status !== 'lost' && r.status !== 'destroyed');
}
