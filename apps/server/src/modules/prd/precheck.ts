import { redact } from '@graph-execution-cloud/shared';
import type { Deps } from '../../deps.js';
import type { UserRow } from '../../lib/auth.js';
import { AppError } from '../../lib/errors.js';
import { getRepoSecrets } from '../repos/service.js';
import { findMissingSections } from './headings.js';

/** The message of a `prd_incomplete` refusal (PRD §10). */
export const prdIncompleteMessage = (sections: string[]) =>
  `The PRD is missing required sections: ${sections.join(', ')}. Write it with /gx-prd and start again.`;

/**
 * The heading precheck (PRD run-redesign R15), always on: a PRD that lacks a required `##`
 * section (or has it empty) is refused with `prd_incomplete` before any run row or charge is
 * written.
 */
export async function precheckPrd(
  deps: Pick<Deps, 'db' | 'crypto' | 'logger'>,
  user: Pick<UserRow, 'id'>,
  prd: string,
  repoIds: string[],
): Promise<void> {
  const missing = findMissingSections(prd);
  if (missing.length === 0) return;

  // The PRD may quote a repo secret: scrub it before any of it reaches the log.
  const secrets = (await Promise.all(repoIds.map((id) => getRepoSecrets(deps.db, id, deps.crypto)))).flatMap((s) =>
    Object.values(s),
  );
  deps.logger.info(
    {
      userId: user.id,
      missing: missing.map((m) => `${m.section} (${m.problem})`),
      prdStart: redact(prd, secrets).slice(0, 200),
    },
    'start refused: PRD incomplete',
  );
  throw new AppError(422, 'prd_incomplete', prdIncompleteMessage(missing.map((m) => m.section)), { missing });
}
