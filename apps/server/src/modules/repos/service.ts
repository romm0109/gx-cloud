import {
  MAX_SECRET_VALUE_BYTES,
  normalizeAllowedHost,
  SetupSpec,
  validateAllowedHost,
  validateSecretName,
  type GitHubRepoChoiceDto,
  type RepoDto,
  type UpdateRepoBody,
} from '@graph-execution-cloud/contracts';
import {
  repos,
  repoSecrets,
  repoSetups,
  type Db,
  type Tx,
} from '@graph-execution-cloud/db';
import { fromApiId, toApiId } from '@graph-execution-cloud/shared';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { getProcessCrypto, type Crypto } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { withGitHub } from '../github/revocation.js';

/**
 * The repos a user selected for gx Cloud, and their per-user settings (data model §4):
 * default base branch, extra allowed hosts, write-only test secrets and the saved setup.
 */

type RepoRow = typeof repos.$inferSelect;

export interface SelectedRepo {
  id: string;
  githubRepoId: number;
  fullName: string;
  defaultBaseBranch: string | null;
  allowedHosts: string[];
  status: string;
}

export const repoNotSelected = (fullName: string) =>
  new AppError(
    404,
    'repo_not_selected',
    `${fullName} isn't one of your repos in gx Cloud. Choose it in Settings › GitHub.`,
  );

const repoIdNotSelected = () =>
  new AppError(
    404,
    'repo_not_selected',
    "That repo isn't one of your repos in gx Cloud. Choose it in Settings › GitHub.",
  );

const githubRepoNotFound = (fullName: string) =>
  new AppError(
    404,
    'github_repo_not_found',
    `GitHub can't find ${fullName}, or your GitHub account can't see it.`,
  );

/** Our own hostnames, which a run may never be allowed to reach as an "extra" host. */
function ownHosts(deps: Pick<Deps, 'config'>): string[] {
  const urls = [
    deps.config.APP_URL,
    deps.config.PUBLIC_API_URL,
    deps.config.EGRESS_PUBLIC_URL,
  ];
  const hosts = new Set<string>();
  for (const u of urls) {
    try {
      hosts.add(new URL(u).hostname.toLowerCase());
    } catch {
      // A bad URL can't be configured (config is validated); ignore defensively.
    }
  }
  return [...hosts];
}

/* ---------------- DTOs ---------------- */

async function toDtos(db: Db | Tx, rows: RepoRow[]): Promise<RepoDto[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [secrets, setups] = await Promise.all([
    db
      .select({
        repoId: repoSecrets.repoId,
        name: repoSecrets.name,
        updatedAt: repoSecrets.updatedAt,
      })
      .from(repoSecrets)
      .where(inArray(repoSecrets.repoId, ids))
      .orderBy(asc(repoSecrets.name)),
    db
      .select({
        repoId: repoSetups.repoId,
        spec: repoSetups.spec,
        lastSucceededAt: repoSetups.lastSucceededAt,
      })
      .from(repoSetups)
      .where(inArray(repoSetups.repoId, ids)),
  ]);
  return rows.map((r) => {
    const setup = setups.find((s) => s.repoId === r.id);
    const spec = setup ? SetupSpec.safeParse(setup.spec) : null;
    return {
      id: toApiId('repo', r.id),
      githubRepoId: r.githubRepoId,
      fullName: r.fullName,
      isPrivate: r.isPrivate,
      defaultBaseBranch: r.defaultBaseBranch,
      allowedHosts: r.allowedHosts,
      secrets: secrets
        .filter((s) => s.repoId === r.id)
        .map((s) => ({ name: s.name, updatedAt: s.updatedAt.toISOString() })),
      setup: setup
        ? {
            spec: spec?.success ? spec.data : SetupSpec.parse({}),
            lastSucceededAt: setup.lastSucceededAt.toISOString(),
          }
        : null,
      status: r.status,
    };
  });
}

async function toDto(db: Db | Tx, row: RepoRow): Promise<RepoDto> {
  return (await toDtos(db, [row]))[0]!;
}

/* ---------------- Lookups ---------------- */

/** The caller's repo by API id (`repo_…`). Throws 404 repo_not_selected for a bad id or another user's repo. */
export async function getOwnedRepo(
  db: Db | Tx,
  userId: string,
  apiId: string,
): Promise<RepoRow> {
  let id: string;
  try {
    id = fromApiId('repo', apiId);
  } catch {
    throw repoIdNotSelected();
  }
  const [row] = await db
    .select()
    .from(repos)
    .where(and(eq(repos.id, id), eq(repos.userId, userId)))
    .limit(1);
  if (!row) throw repoIdNotSelected();
  return row;
}

export async function listRepos(
  db: Db | Tx,
  userId: string,
): Promise<RepoDto[]> {
  const rows = await db
    .select()
    .from(repos)
    .where(eq(repos.userId, userId))
    .orderBy(asc(sql`lower(${repos.fullName})`));
  return toDtos(db, rows);
}

export async function getRepoByName(
  db: Db | Tx,
  userId: string,
  owner: string,
  name: string,
): Promise<RepoDto> {
  const fullName = `${owner}/${name}`;
  const [row] = await db
    .select()
    .from(repos)
    .where(
      and(
        eq(repos.userId, userId),
        eq(sql`lower(${repos.fullName})`, fullName.toLowerCase()),
      ),
    )
    .limit(1);
  if (!row) throw repoNotSelected(fullName);
  return toDto(db, row);
}

export async function getRepoDto(db: Db | Tx, row: RepoRow): Promise<RepoDto> {
  return toDto(db, row);
}

/** The user's selected repos by full name (case-insensitive). Missing names are reported, not thrown. */
export async function findSelectedRepos(
  db: Db | Tx,
  userId: string,
  fullNames: string[],
): Promise<{ found: SelectedRepo[]; missing: string[] }> {
  if (fullNames.length === 0) return { found: [], missing: [] };
  const lowered = [...new Set(fullNames.map((n) => n.toLowerCase()))];
  const rows = await db
    .select()
    .from(repos)
    .where(
      and(
        eq(repos.userId, userId),
        inArray(sql<string>`lower(${repos.fullName})`, lowered),
      ),
    );
  const byName = new Map(rows.map((r) => [r.fullName.toLowerCase(), r]));
  const found: SelectedRepo[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const name of fullNames) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const r = byName.get(key);
    if (!r) {
      missing.push(name);
      continue;
    }
    found.push({
      id: r.id,
      githubRepoId: r.githubRepoId,
      fullName: r.fullName,
      defaultBaseBranch: r.defaultBaseBranch,
      allowedHosts: r.allowedHosts,
      status: r.status,
    });
  }
  return { found, missing };
}

/** Decrypted test secrets of one repo, for the runner's configuration only. */
export async function getRepoSecrets(
  db: Db | Tx,
  repoId: string,
  crypto: Crypto = getProcessCrypto(),
): Promise<Record<string, string>> {
  const rows = await db
    .select()
    .from(repoSecrets)
    .where(eq(repoSecrets.repoId, repoId))
    .orderBy(asc(repoSecrets.name));
  const out: Record<string, string> = {};
  for (const r of rows)
    out[r.name] = crypto.decrypt(r.ciphertext, r.encryptionKeyVersion);
  return out;
}

export async function getSavedSetup(
  db: Db | Tx,
  repoId: string,
): Promise<{ spec: unknown; specVersion: number } | null> {
  const [row] = await db
    .select({ spec: repoSetups.spec, specVersion: repoSetups.specVersion })
    .from(repoSetups)
    .where(eq(repoSetups.repoId, repoId))
    .limit(1);
  return row ?? null;
}

/* ---------------- GitHub ---------------- */

/** The user's GitHub repos, live from GitHub, with the ones they selected marked. */
export async function listGitHubRepos(
  deps: Deps,
  userId: string,
): Promise<GitHubRepoChoiceDto[]> {
  const ghRepos = await withGitHub(deps, userId, (token) =>
    deps.github.listRepos(token),
  );
  const selected = await deps.db
    .select({ githubRepoId: repos.githubRepoId })
    .from(repos)
    .where(eq(repos.userId, userId));
  const selectedIds = new Set(selected.map((r) => r.githubRepoId));
  return ghRepos
    .map((r) => ({
      githubRepoId: r.id,
      fullName: r.fullName,
      isPrivate: r.private,
      canPush: r.canPush,
      selected: selectedIds.has(r.id),
    }))
    .sort((a, b) =>
      a.fullName.toLowerCase().localeCompare(b.fullName.toLowerCase()),
    );
}

/** Selects a repo (idempotent: selecting it again refreshes its name and keeps one row). */
export async function selectRepo(
  deps: Deps,
  userId: string,
  fullName: string,
): Promise<RepoDto> {
  const gh = await withGitHub(deps, userId, (token) =>
    deps.github.getRepo(token, fullName),
  );
  if (!gh) throw githubRepoNotFound(fullName);
  const now = deps.clock.now();
  await deps.db
    .insert(repos)
    .values({
      userId,
      githubRepoId: gh.id,
      fullName: gh.fullName,
      isPrivate: gh.private,
      status: 'active',
      lastCheckedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [repos.userId, repos.githubRepoId],
      set: {
        fullName: gh.fullName,
        isPrivate: gh.private,
        status: 'active',
        lastCheckedAt: now,
        updatedAt: now,
      },
    });
  const [row] = await deps.db
    .select()
    .from(repos)
    .where(and(eq(repos.userId, userId), eq(repos.githubRepoId, gh.id)))
    .limit(1);
  return toDto(deps.db, row!);
}

/* ---------------- Settings ---------------- */

export async function updateRepo(
  deps: Deps,
  userId: string,
  repo: RepoRow,
  body: UpdateRepoBody,
): Promise<RepoDto> {
  if (repo.userId !== userId) throw repoIdNotSelected();
  const set: Partial<typeof repos.$inferInsert> = {};

  if (body.defaultBaseBranch !== undefined) {
    const branch = body.defaultBaseBranch?.trim() || null;
    if (branch !== null) {
      const sha = await withGitHub(deps, userId, (token) =>
        deps.github.getBranchSha(token, repo.fullName, branch),
      );
      if (!sha)
        throw new AppError(
          400,
          'branch_not_found',
          `${branch} doesn't exist in ${repo.fullName}.`,
        );
    }
    set.defaultBaseBranch = branch;
  }

  if (body.allowedHosts !== undefined) {
    const own = ownHosts(deps);
    const accepted: string[] = [];
    for (const raw of body.allowedHosts) {
      const err = validateAllowedHost(raw, accepted, own);
      if (err) throw new AppError(400, 'invalid_request', err, { host: raw });
      accepted.push(normalizeAllowedHost(raw));
    }
    set.allowedHosts = accepted;
  }

  if (Object.keys(set).length === 0) return toDto(deps.db, repo);
  const [row] = await deps.db
    .update(repos)
    .set({ ...set, updatedAt: deps.clock.now() })
    .where(and(eq(repos.id, repo.id), eq(repos.userId, userId)))
    .returning();
  if (!row) throw repoIdNotSelected();
  return toDto(deps.db, row);
}

/** Adds or replaces a test secret. The value is encrypted and never returned. */
export async function putSecret(
  db: Db | Tx,
  repoId: string,
  name: string,
  value: string,
  crypto: Crypto = getProcessCrypto(),
): Promise<void> {
  const nameError = validateSecretName(name);
  if (nameError) throw new AppError(400, 'invalid_secret_name', nameError);
  if (
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > MAX_SECRET_VALUE_BYTES
  ) {
    throw new AppError(
      400,
      'invalid_secret_value',
      'Enter a value of at most 64 KB.',
    );
  }
  const { ciphertext, keyVersion } = crypto.encrypt(value);
  await db
    .insert(repoSecrets)
    .values({ repoId, name, ciphertext, encryptionKeyVersion: keyVersion })
    .onConflictDoUpdate({
      target: [repoSecrets.repoId, repoSecrets.name],
      set: {
        ciphertext,
        encryptionKeyVersion: keyVersion,
        updatedAt: sql`now()`,
      },
    });
}

/** Deletes a test secret. A missing one is fine. */
export async function deleteSecret(
  db: Db | Tx,
  repoId: string,
  name: string,
): Promise<void> {
  await db
    .delete(repoSecrets)
    .where(and(eq(repoSecrets.repoId, repoId), eq(repoSecrets.name, name)));
}

/** Deletes the saved setup; the next run works it out again. */
export async function clearSetup(db: Db | Tx, repoId: string): Promise<void> {
  await db.delete(repoSetups).where(eq(repoSetups.repoId, repoId));
}

/** Deletes the repo row; cascades remove its secrets and saved setup. */
export async function unselectRepo(db: Db | Tx, repoId: string): Promise<void> {
  await db.delete(repos).where(eq(repos.id, repoId));
}
