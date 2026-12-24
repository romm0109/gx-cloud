import type { JobHandler } from '../../worker/jobs.js';

export interface RevokeGitHubPayload {
  userId: string;
  /** base64 of the deleted row's ciphertext. */
  tokenCiphertext: string;
  keyVersion: number;
}

const alreadyGone = (err: unknown) => {
  const status = (err as { status?: unknown } | null)?.status;
  return status === 401 || status === 404;
};

/** Revokes our OAuth grant on GitHub after a disconnect. 401/404: already gone. Other errors retry. */
export const revokeGitHub: JobHandler<RevokeGitHubPayload> = async (
  { tokenCiphertext, keyVersion },
  deps,
) => {
  const token = deps.crypto.decrypt(
    Buffer.from(tokenCiphertext, 'base64'),
    keyVersion,
  );
  try {
    await deps.github.revokeGrant(token);
  } catch (err) {
    if (alreadyGone(err)) return;
    throw err;
  }
};
