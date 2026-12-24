import { CONTACT_EMAIL } from '@graph-execution-cloud/shared';

/** `github_trial` values the OAuth callback puts in the dashboard URL (next to `github_error`). */
export type GitHubTrialCode = 'granted' | 'already_claimed';

export const GITHUB_TRIAL_CODES: readonly GitHubTrialCode[] = [
  'granted',
  'already_claimed',
];

export const GITHUB_TRIAL_MESSAGES: Record<GitHubTrialCode, string> = {
  granted: 'You have 10 free working hours.',
  already_claimed: `This GitHub account already used its free trial. Need more hours? Email ${CONTACT_EMAIL}.`,
};

export function isGitHubTrialCode(code: string | null): code is GitHubTrialCode {
  return code !== null && (GITHUB_TRIAL_CODES as readonly string[]).includes(code);
}

/** The message with the contact email as a mailto link. */
export function TrialNote({ code }: { code: GitHubTrialCode }) {
  const [before, after] = GITHUB_TRIAL_MESSAGES[code].split(CONTACT_EMAIL);
  if (after === undefined) return <>{before}</>;
  return (
    <>
      {before}
      <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
      {after}
    </>
  );
}
