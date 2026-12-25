import { AuthMethods, setGitHost } from '@graph-execution-cloud/contracts';
import { apiUrl } from './client';

let model: string | null = null;

/** The one model every Claude run uses, when the server has its own (`AI_MODEL`). */
export const ownModel = (): string | null => model;

/** Asks the server, before the first page, what the texts depend on. No answer: the defaults. */
export async function loadServerInfo(): Promise<void> {
  try {
    const res = await fetch(apiUrl('/api/v1/auth/methods'), {
      credentials: 'include',
      signal: AbortSignal.timeout(3000),
    });
    const info = AuthMethods.parse(await res.json());
    setGitHost(info.gitHost);
    model = info.ownModel;
  } catch {
    /* the pages show that the server doesn't answer */
  }
}
