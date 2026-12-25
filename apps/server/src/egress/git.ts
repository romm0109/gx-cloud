import type {
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http';
import { runRepos, withTx } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { gitWebUrl } from '../config.js';
import { AppError } from '../lib/errors.js';
import { gitBasicAuth, holdGitToken } from '../lib/git-token.js';
import { handleGitHubRevoked } from '../modules/github/revocation.js';
import { repoAccessLostText } from '../modules/prs/github-hold.js';
import { markRepoAccessLost } from '../modules/prs/repo-access-lost.js';
import { getGitHubToken } from '../modules/github/service.js';
import { EgressError, requireRun, type EgressDeps } from './auth.js';
import { forward } from './forward.js';

// GitLab projects can be in nested groups: `<group>/<subgroup>/<repo>`.
const GIT_PATH =
  /^\/git\/((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+?)\.git(\/.*)?$/;
const PASS_HEADERS = [
  'content-type',
  'content-encoding',
  'accept',
  'git-protocol',
  'user-agent',
];

/**
 * `/git/<owner>/<repo>.git/<rest>`: git smart HTTP, clone and fetch only, for the run's own
 * repos. The gateway adds the user's GitHub token; the sandbox never sees it.
 */
export async function handleGit(
  req: IncomingMessage,
  res: ServerResponse,
  deps: EgressDeps,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://egress');
  const m = GIT_PATH.exec(url.pathname);
  if (!m)
    throw new EgressError(404, 'not_found', 'Use /git/<owner>/<repo>.git.');
  const [, name, rest = ''] = m as unknown as [
    string,
    string,
    string | undefined,
  ];

  // Only the runner clones through the gateway: the agents' token isn't taken here.
  const { run } = await requireRun(deps, req, { runTokenOnly: true });

  const fullName = name.toLowerCase();
  const rows = await deps.db
    .select({ fullName: runRepos.fullName })
    .from(runRepos)
    .where(eq(runRepos.runId, run.id));
  const repo = rows.find((r) => r.fullName.toLowerCase() === fullName);
  if (!repo)
    throw new EgressError(
      403,
      'repo_not_in_run',
      `${name} isn’t one of this run’s repos.`,
    );

  const service = url.searchParams.get('service') ?? '';
  if (
    rest.includes('git-receive-pack') ||
    service.includes('git-receive-pack')
  ) {
    throw new EgressError(
      403,
      'push_not_allowed',
      'Pushing through the gateway isn’t allowed. gx Cloud pushes the run’s branches itself.',
    );
  }

  let token: string;
  try {
    token = await getGitHubToken(deps.db, run.userId, deps.crypto);
  } catch (err) {
    if (err instanceof AppError)
      throw new EgressError(403, err.code, err.message);
    throw err;
  }

  const base = gitWebUrl(deps.config);
  const target = new URL(`${base}/${repo.fullName}.git${rest}${url.search}`);
  const headers: OutgoingHttpHeaders = {
    authorization: `Basic ${gitBasicAuth(token)}`,
  };
  for (const h of PASS_HEADERS) {
    const v = req.headers[h];
    if (v !== undefined) headers[h] = v;
  }

  // GitHub rejecting the token (PRD 7.2): the connection is revoked (the run holds); the
  // sandbox gets a 403, never GitHub's 401 (which would make git ask for a password). The repo
  // gone (404) or forbidden (403): we lost access to it (R4.5).
  const release = holdGitToken(token);
  const status = await forward(
    req,
    res,
    target,
    headers,
    undefined,
    (s) => s === 401 || s === 403 || s === 404,
  ).finally(release);
  deps.logger.info(
    {
      runId: run.id,
      method: req.method,
      repo: repo.fullName,
      path: rest,
      status,
    },
    'egress git',
  );
  if (status === 401) {
    // No account-level `github_needed`: the run sends its own once it waits for GitHub
    // (`holdRunForGitHub`), so the user gets one notification, not two.
    await withTx(deps.db, (tx) =>
      handleGitHubRevoked(tx, deps, run.userId, { notify: false }),
    );
    throw new EgressError(
      403,
      'github_revoked',
      'GitHub access was revoked. The user must reconnect GitHub in Settings to continue.',
    );
  }
  if (status === 403 || status === 404) {
    // The connection is fine, the repo is gone or forbidden: the run's GitHub access is blocked as
    // `repo_access_lost` with the repo. The sandbox's clone fails; its slice then waits for the
    // access instead of being replaced (`holdSliceForGitHub`), and **Try again** or the hourly
    // `check_repo_access` start it again once the access is back.
    await withTx(deps.db, (tx) =>
      markRepoAccessLost(tx, run.id, repo.fullName, deps.clock.now()),
    );
    throw new EgressError(
      403,
      'repo_access_lost',
      repoAccessLostText(repo.fullName),
    );
  }
}
