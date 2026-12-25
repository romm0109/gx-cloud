import {
  PROVIDER_BILLER,
  type AccessMode as RunAccessMode,
  type Autonomy,
  type ModelPair,
  type PrSize,
  type Provider,
  type StartRunInput,
} from '@graph-execution-cloud/contracts';
import {
  agentCredentials,
  githubConnections,
  repos,
} from '@graph-execution-cloud/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import type { UserRow } from '../../lib/auth.js';
import { AppError } from '../../lib/errors.js';
import type { GitHubRepo } from '../../providers/github/types.js';
import {
  handleGitHubRevoked,
  isGitHubAuthError,
} from '../github/revocation.js';
import { connectionToken } from '../github/service.js';
import { RUN_LIMITS, type RunLimits } from '../usage/limits.js';
import {
  effectiveProvider,
  providerUnavailable,
  runModels,
  userModels,
} from './provider.js';

/**
 * The checks before a run starts (PRD 6.2) that don't need the transaction. They call
 * GitHub, so they run before it, one repo at a time in parallel, to answer within 2 seconds.
 */

export interface CheckedRepo {
  repoId: string;
  githubRepoId: number;
  fullName: string;
  baseBranch: string;
  baseSha: string;
}

export interface CheckedStart {
  title: string;
  provider: Provider;
  /** The user's current models for `provider`, stored on the run. */
  models: ModelPair;
  accessMode: RunAccessMode;
  autonomy: Autonomy;
  taskApproval: boolean;
  slicePrs: boolean;
  /** Stored as given even when `slicePrs` is false (the planner ignores it then). */
  prSize: PrSize;
  limits: RunLimits;
  repos: CheckedRepo[];
}

const appUrl = (deps: Pick<Deps, 'config'>) =>
  deps.config.APP_URL.replace(/\/$/, '');

export const githubNotConnectedForRun = (deps: Pick<Deps, 'config'>) =>
  new AppError(
    403,
    'github_not_connected',
    `Connect GitHub first at ${appUrl(deps)}/settings.`,
  );
export const githubRevokedForRun = (deps: Pick<Deps, 'config'>) =>
  new AppError(
    403,
    'github_revoked',
    `gx Cloud's GitHub access was revoked. Reconnect at ${appUrl(deps)}/settings.`,
  );

/** `api_key` mode without a valid key of the provider's company. A resume can't change the access mode. */
export const accessMissing = (
  deps: Pick<Deps, 'config'>,
  provider: Provider,
  action: 'start' | 'resume' = 'start',
) => {
  const next =
    action === 'resume'
      ? 'then resume the run.'
      : 'or start the run with accessMode "subscription".';
  return provider === 'codex'
    ? new AppError(
        400,
        'codex_access_missing',
        `Add your OpenAI API key at ${appUrl(deps)}/settings, ${next}`,
      )
    : new AppError(
        400,
        'claude_access_missing',
        `Add your Anthropic API key at ${appUrl(deps)}/settings, ${next}`,
      );
};

/** The user's GitHub token. Throws `github_not_connected` or `github_revoked` without an active connection. */
async function githubTokenForRun(deps: Deps, userId: string): Promise<string> {
  const [conn] = await deps.db
    .select()
    .from(githubConnections)
    .where(eq(githubConnections.userId, userId))
    .limit(1);
  if (!conn) throw githubNotConnectedForRun(deps);
  if (conn.status === 'revoked') throw githubRevokedForRun(deps);
  return connectionToken(conn, deps.crypto);
}

/** Whether the user has a valid API key of the provider's company. */
async function hasValidKey(
  deps: Pick<Deps, 'db'>,
  userId: string,
  provider: Provider,
): Promise<boolean> {
  const [cred] = await deps.db
    .select({ status: agentCredentials.status })
    .from(agentCredentials)
    .where(
      and(
        eq(agentCredentials.userId, userId),
        eq(agentCredentials.provider, PROVIDER_BILLER[provider]),
      ),
    )
    .limit(1);
  return cred?.status === 'valid';
}

/**
 * What a resumed run can't work without, refused as a start is: GitHub connected, its token still
 * accepted, and in `api_key` mode a valid key. The run stays cancelled and resumable. It calls
 * GitHub, so it runs before the resume's transaction.
 */
export async function checkResumeAccess(
  deps: Deps,
  run: { userId: string; provider: Provider; accessMode: RunAccessMode },
): Promise<void> {
  const token = await githubTokenForRun(deps, run.userId);
  try {
    await deps.github.getUser(token);
  } catch (err) {
    if (!isGitHubAuthError(err)) throw err;
    await deps.db.transaction((tx) =>
      handleGitHubRevoked(tx, deps, run.userId),
    );
    throw githubRevokedForRun(deps);
  }
  if (
    run.accessMode === 'api_key' &&
    !(await hasValidKey(deps, run.userId, run.provider))
  )
    throw accessMissing(deps, run.provider, 'resume');
}

/** The run's title: the PRD's first `# ` heading, else the PRD file name, else `Untitled run`. */
export function runTitle(prd: string, prdPath?: string): string {
  for (const line of prd.split(/\r?\n/)) {
    if (line.startsWith('# ')) {
      const t = line.slice(2).trim();
      if (t) return t.slice(0, 200);
    }
  }
  if (prdPath) {
    const base = prdPath.split(/[\\/]/).pop() ?? '';
    const name = base.replace(/\.[^.]*$/, '').trim();
    if (name) return name.slice(0, 200);
  }
  return 'Untitled run';
}

/**
 * Selects a repo for the user as the settings page would (local development only). Returns
 * null when GitHub can't see it, so the usual `repo_not_connected` answer follows.
 */
async function autoSelectRepo(
  deps: Deps,
  userId: string,
  token: string,
  fullName: string,
): Promise<typeof repos.$inferSelect | null> {
  const gh = await deps.github.getRepo(token, fullName);
  if (!gh) return null;
  const now = deps.clock.now();
  const [row] = await deps.db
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
      set: { fullName: gh.fullName, isPrivate: gh.private, updatedAt: now },
    })
    .returning();
  return row ?? null;
}

export async function checkStart(
  deps: Deps,
  user: UserRow,
  input: StartRunInput,
): Promise<CheckedStart> {
  if (!user.emailVerifiedAt) {
    throw new AppError(
      403,
      'email_not_verified',
      `Verify your email before starting a run. We sent a link to ${user.email}.`,
    );
  }

  const provider = effectiveProvider(deps.config, user, input.provider);
  if (provider === 'codex' && !deps.config.FEATURE_CODEX)
    throw providerUnavailable();

  const token = await githubTokenForRun(deps, user.id);

  const lowered = input.repos.map((r) => r.fullName.toLowerCase());
  const rows = await deps.db
    .select()
    .from(repos)
    .where(
      and(
        eq(repos.userId, user.id),
        inArray(sql<string>`lower(${repos.fullName})`, lowered),
      ),
    );
  const byName = new Map(rows.map((r) => [r.fullName.toLowerCase(), r]));
  // Local development: a repo not selected in the settings is selected now, so a run can
  // name any repo the user's GitHub account can push to.
  if (deps.config.NODE_ENV === 'development') {
    for (const r of input.repos) {
      if (byName.has(r.fullName.toLowerCase())) continue;
      const row = await autoSelectRepo(deps, user.id, token, r.fullName);
      if (row) byName.set(r.fullName.toLowerCase(), row);
    }
  }
  const selected = input.repos.map((r) => {
    const row = byName.get(r.fullName.toLowerCase());
    if (!row) {
      throw new AppError(
        404,
        'repo_not_connected',
        `${r.fullName} isn't connected to gx Cloud. Connect it at ${appUrl(deps)}/settings.`,
        { repo: r.fullName },
      );
    }
    return { input: r, row };
  });

  const now = deps.clock.now();
  const setRepoStatus = (id: string, set: Partial<typeof repos.$inferInsert>) =>
    deps.db
      .update(repos)
      .set({ ...set, lastCheckedAt: now, updatedAt: now })
      .where(eq(repos.id, id));

  const settled = await Promise.allSettled(
    selected.map(async ({ input: r, row }): Promise<CheckedRepo> => {
      const gh: GitHubRepo | null = await deps.github.getRepo(
        token,
        row.fullName,
      );
      if (!gh) {
        await setRepoStatus(row.id, { status: 'not_found' });
        throw new AppError(
          404,
          'repo_not_found',
          `${row.fullName} doesn't exist on GitHub, or your GitHub account can't see it.`,
          { repo: row.fullName },
        );
      }
      if (!gh.canPush) {
        await setRepoStatus(row.id, { status: 'no_access' });
        throw new AppError(
          403,
          'no_write_access',
          `You don't have write access to ${gh.fullName} on GitHub, so gx Cloud can't open a pull request there.`,
          { repo: gh.fullName },
        );
      }
      const baseBranch =
        r.baseBranch ?? row.defaultBaseBranch ?? gh.defaultBranch;
      const baseSha = await deps.github.getBranchSha(
        token,
        gh.fullName,
        baseBranch,
      );
      if (!baseSha) {
        throw new AppError(
          400,
          'base_branch_not_found',
          `Branch ${baseBranch} doesn't exist in ${gh.fullName}.`,
          {
            repo: gh.fullName,
            branch: baseBranch,
          },
        );
      }
      await setRepoStatus(row.id, { fullName: gh.fullName, status: 'active' });
      return {
        repoId: row.id,
        githubRepoId: gh.id,
        fullName: gh.fullName,
        baseBranch,
        baseSha,
      };
    }),
  );

  if (
    settled.some((s) => s.status === 'rejected' && isGitHubAuthError(s.reason))
  ) {
    await deps.db.transaction((tx) => handleGitHubRevoked(tx, deps, user.id));
    throw githubRevokedForRun(deps);
  }
  const failed = settled.find((s) => s.status === 'rejected');
  if (failed) throw (failed as PromiseRejectedResult).reason;
  const checkedRepos = settled.map(
    (s) => (s as PromiseFulfilledResult<CheckedRepo>).value,
  );

  const hasKey = await hasValidKey(deps, user.id, provider);
  const accessMode: RunAccessMode =
    input.accessMode ?? (hasKey ? 'api_key' : 'subscription');
  if (accessMode === 'api_key' && !hasKey) throw accessMissing(deps, provider);
  // A server with a model of its own has no subscription to sign in to.
  if (
    deps.config.AI_MODEL &&
    provider === 'claude' &&
    accessMode === 'subscription'
  )
    throw new AppError(
      400,
      'claude_access_missing',
      `Add your key for this server's AI model at ${appUrl(deps)}/settings, then start the run.`,
    );

  return {
    title: runTitle(input.prd, input.prdPath),
    provider,
    models: runModels(userModels(user, provider), provider, input.models),
    accessMode,
    autonomy: input.autonomy ?? user.defaultAutonomy,
    taskApproval: input.taskApproval ?? user.defaultTaskApproval,
    slicePrs: input.slicePrs ?? user.slicePrs,
    prSize: input.prSize ?? user.prSize,
    limits: RUN_LIMITS,
    repos: checkedRepos,
  };
}
