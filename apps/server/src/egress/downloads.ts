import { runs, sandboxes, type Db } from '@graph-execution-cloud/db';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { Deps } from '../deps.js';

/**
 * A sandbox's download window: the hosts runtime versions the image lacks come from (Python's,
 * Java's and Ruby's builds are on GitHub), which no sandbox reaches otherwise: anything that can
 * write to GitHub can send a repo's code out. The runner opens the window before any repo code
 * runs (no install command, no agent yet), downloads every repo's versions, uploads them for the
 * run's later sandboxes (`runs/<id>/toolchain.tar.gz`), and closes it. A sandbox opens it once:
 * after the close, or `OPEN_DEADLINE_MS` after the sandbox was created, it stays shut, so code
 * that later reads the run token can't open it again.
 */

export const DOWNLOAD_HOSTS = [
  'github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  // mise's version lists and Java's builds.
  'mise-versions.jdx.dev',
  'mise-java.jdx.dev',
  'api.adoptium.net',
  // Ruby's sources (mise builds Ruby with ruby-build).
  'cache.ruby-lang.org',
  // The trust roots mise checks Python's and Ruby's GitHub artifact attestations against
  // (Sigstore's public-good TUF repository and GitHub's own). Without them the install fails.
  'tuf-repo-cdn.sigstore.dev',
  'tuf-repo.github.com',
] as const;

/** How long an open window lasts at most, when the runner doesn't close it itself. */
export const DOWNLOAD_WINDOW_MS = 15 * 60_000;
/** How soon after the sandbox was created the window can open (a restore takes up to 20 minutes). */
export const OPEN_DEADLINE_MS = 45 * 60_000;

/** Where a run's downloaded runtime versions are kept. Under the run's prefix: purged with it. */
export const toolchainKey = (runId: string) => `runs/${runId}/toolchain.tar.gz`;

export function isDownloadHost(host: string, port: number): boolean {
  return port === 443 && (DOWNLOAD_HOSTS as readonly string[]).includes(host);
}

/** Opens the sandbox's window, if it never opened or closed and the sandbox is new. */
export async function openDownloads(
  deps: Pick<Deps, 'db' | 'clock'>,
  sandboxId: string,
): Promise<boolean> {
  const now = deps.clock.now();
  const rows = await deps.db
    .update(sandboxes)
    .set({ downloadsOpenedAt: now })
    .where(
      and(
        eq(sandboxes.id, sandboxId),
        isNull(sandboxes.downloadsOpenedAt),
        isNull(sandboxes.downloadsClosedAt),
        gt(sandboxes.createdAt, new Date(now.getTime() - OPEN_DEADLINE_MS)),
      ),
    )
    .returning({ id: sandboxes.id });
  return rows.length > 0;
}

/**
 * Closes the window for good (also one that never opened). `saved`: the sandbox uploaded the
 * run's versions while it was open; the run's later sandboxes get them.
 */
export async function closeDownloads(
  deps: Pick<Deps, 'db' | 'clock'>,
  run: { id: string },
  sandbox: { id: string },
  saved: boolean,
): Promise<void> {
  const now = deps.clock.now();
  const closed = await deps.db
    .update(sandboxes)
    .set({ downloadsClosedAt: now })
    .where(and(eq(sandboxes.id, sandbox.id), isNull(sandboxes.downloadsClosedAt)))
    .returning({ openedAt: sandboxes.downloadsOpenedAt });
  // Only the close that ends an open window records the upload: a sandbox whose window was
  // already shut (its repo code may have run) can't point the run at its files.
  if (saved && closed[0]?.openedAt)
    await deps.db
      .update(runs)
      .set({ toolchainRef: toolchainKey(run.id), updatedAt: now })
      .where(eq(runs.id, run.id));
}

/** Whether the sandbox's window is open now: read fresh, never from a cache, so a close is at once. */
export async function downloadsOpen(
  db: Db,
  sandboxId: string,
  now: Date,
): Promise<boolean> {
  const [row] = await db
    .select({
      openedAt: sandboxes.downloadsOpenedAt,
      closedAt: sandboxes.downloadsClosedAt,
    })
    .from(sandboxes)
    .where(eq(sandboxes.id, sandboxId))
    .limit(1);
  return (
    !!row?.openedAt &&
    !row.closedAt &&
    now.getTime() < row.openedAt.getTime() + DOWNLOAD_WINDOW_MS
  );
}
