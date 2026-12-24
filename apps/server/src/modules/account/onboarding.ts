import {
  ONBOARDING_REPO_PREVIEW,
  type OnboardingDto,
} from '@graph-execution-cloud/contracts';
import { apiKeys, repos, type Db } from '@graph-execution-cloud/db';
import { asc, count, eq, isNotNull, and, sql } from 'drizzle-orm';
import { listConnectedApps } from '../connected-apps/service.js';
import { getCredentials } from '../credentials/service.js';
import { getConnection } from '../github/service.js';

/**
 * The onboarding checklist's state. Stored data only, never a GitHub call:
 * the page polls this every 3 seconds while it waits for the agent.
 */
export async function getOnboarding(
  db: Db,
  userId: string,
  now: Date,
): Promise<OnboardingDto> {
  const [
    connection,
    repoRows,
    [repoTotal],
    [keyTotal],
    [usedKey],
    apps,
    credentials,
  ] = await Promise.all([
    getConnection(db, userId),
    db
      .select({ fullName: repos.fullName })
      .from(repos)
      .where(eq(repos.userId, userId))
      .orderBy(asc(sql`lower(${repos.fullName})`))
      .limit(ONBOARDING_REPO_PREVIEW),
    db.select({ n: count() }).from(repos).where(eq(repos.userId, userId)),
    db.select({ n: count() }).from(apiKeys).where(eq(apiKeys.userId, userId)),
    db
      .select({ id: apiKeys.id })
      .from(apiKeys)
      .where(and(eq(apiKeys.userId, userId), isNotNull(apiKeys.lastUsedAt)))
      .limit(1),
    listConnectedApps(db, userId, now),
    getCredentials(db, userId),
  ]);

  const repoCount = Number(repoTotal?.n ?? 0);
  const keyCount = Number(keyTotal?.n ?? 0);
  const agentConnected =
    usedKey !== undefined || apps.some((app) => app.lastUsedAt !== null);
  return {
    github: {
      connected: connection.connected,
      login: connection.connected ? connection.login : null,
      revoked: connection.connected && connection.status === 'revoked',
      repos: repoRows.map((r) => r.fullName),
      repoCount,
    },
    apiKeys: { count: keyCount },
    agentConnected,
    claudeAccess: credentials.anthropic?.status === 'valid' ? 'api_key' : null,
    // The agent and Claude steps are optional (PRD §7.5). An agent connected through OAuth
    // needs no key.
    done:
      connection.connected && repoCount > 0 && (keyCount > 0 || agentConnected),
  };
}
