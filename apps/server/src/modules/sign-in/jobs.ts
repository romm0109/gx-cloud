import type { JobHandler } from '../../worker/jobs.js';
import { deleteExpiredCodes } from './codes.js';

/** Every minute: deletes the sign-in codes no runner took within 10 minutes (R4.1). */
export const signInCodesCleanupJob: JobHandler<unknown> = async (
  _payload,
  deps,
) => {
  await deleteExpiredCodes(deps.db, deps.clock.now());
};
