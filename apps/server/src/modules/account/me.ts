import type { Me } from '@graph-execution-cloud/contracts';
import { userIdentities, type Db } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, eq } from 'drizzle-orm';
import type { Config } from '../../config.js';
import { effectiveApproval } from '../../lib/approval.js';
import type { UserRow } from '../../lib/auth.js';

export async function toMe(
  db: Db,
  user: UserRow,
  config: Pick<Config, 'SIGNUP_APPROVAL_EMAIL' | 'SIGNUP_ALLOWLIST'>,
): Promise<Me> {
  const [google] = await db
    .select({ email: userIdentities.email })
    .from(userIdentities)
    .where(
      and(
        eq(userIdentities.userId, user.id),
        eq(userIdentities.provider, 'google'),
      ),
    )
    .limit(1);
  return {
    id: toApiId('usr', user.id),
    email: user.email,
    emailVerified: user.emailVerifiedAt !== null,
    approval: effectiveApproval(user, config),
    timezone: user.timezone,
    createdAt: user.createdAt.toISOString(),
    hasPassword: user.passwordHash !== null,
    google: google ? { email: google.email } : null,
  };
}
