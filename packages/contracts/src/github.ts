import { z } from 'zod';

/** The OAuth scopes gx Cloud asks GitHub for. */
export const GITHUB_SCOPES = ['repo', 'read:org', 'workflow'] as const;
export type GitHubScope = (typeof GITHUB_SCOPES)[number];

export const GitHubConnectionStatus = z.enum(['active', 'revoked']);
export type GitHubConnectionStatus = z.infer<typeof GitHubConnectionStatus>;

export const GitHubConnectionDto = z.discriminatedUnion('connected', [
  z.object({ connected: z.literal(false) }),
  z.object({
    connected: z.literal(true),
    login: z.string(),
    status: GitHubConnectionStatus,
    scopes: z.array(z.string()),
    missingScopes: z.array(z.string()),
    connectedAt: z.string(),
  }),
]);
export type GitHubConnectionDto = z.infer<typeof GitHubConnectionDto>;

export const GitHubReturnTo = z.enum(['settings', 'onboarding']);
export type GitHubReturnTo = z.infer<typeof GitHubReturnTo>;

/** `github_error` values the OAuth callback puts in the dashboard URL. */
export type GitHubErrorCode =
  'denied' | 'already_linked' | 'expired' | 'github_unavailable';

export const GITHUB_ERROR_MESSAGES: Record<GitHubErrorCode, string> = {
  denied: "GitHub connection was cancelled. Connect again when you're ready.",
  already_linked:
    'That GitHub account is already connected to another gx Cloud account. Disconnect it there first.',
  expired: 'The GitHub sign-in took too long. Try connecting again.',
  github_unavailable:
    "GitHub didn't respond. Try connecting again in a minute.",
};
