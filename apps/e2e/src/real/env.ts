/** What the real tier needs from the owner's shell (apps/e2e/README.md, "Real tier"). */
export interface RealEnv {
  githubClientId: string;
  githubClientSecret: string;
  /** `owner/name`: the main test repo. */
  repo: string;
  /** `owner/name`: the second repo of the multi-repo run. */
  repo2: string;
  anthropicApiKey: string;
  /**
   * The API's port. Fixed, because the GitHub OAuth app's callback URL is registered once:
   * `http://127.0.0.1:4300/api/v1/github/callback` (`GX_E2E_REAL_PORT`, default 4300).
   */
  apiPort: number;
}

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name} (see apps/e2e/README.md)`);
  return value;
}

function repoName(name: string): string {
  const value = required(name);
  if (!REPO_RE.test(value))
    throw new Error(`${name} must look like owner/name, got "${value}" (see apps/e2e/README.md)`);
  return value;
}

/** Reads the real tier's variables, in this order, and throws for the first one missing. */
export function realEnv(): RealEnv {
  const githubClientId = required('GITHUB_CLIENT_ID');
  const githubClientSecret = required('GITHUB_CLIENT_SECRET');
  const repo = repoName('GX_E2E_REPO');
  const repo2 = repoName('GX_E2E_REPO_2');
  const anthropicApiKey = required('ANTHROPIC_API_KEY');

  const rawPort = process.env.GX_E2E_REAL_PORT?.trim() || '4300';
  const apiPort = Number(rawPort);
  if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535)
    throw new Error(`GX_E2E_REAL_PORT must be a port number, got "${rawPort}" (see apps/e2e/README.md)`);

  return { githubClientId, githubClientSecret, repo, repo2, anthropicApiKey, apiPort };
}
