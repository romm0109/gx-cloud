import type { OnboardingDto } from '@graph-execution-cloud/contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch, type ApiError } from './client';

export const ONBOARDING_KEY = ['onboarding'] as const;
/** How often step 3 asks whether the agent has called us yet. */
export const AGENT_POLL_MS = 3000;

/**
 * Each onboarding step's state. With `watchAgent`, polls every 3 seconds until the
 * agent has connected (the page turns `watchAgent` off again after 2 minutes).
 */
export function useOnboarding({
  watchAgent = false,
}: { watchAgent?: boolean } = {}) {
  return useQuery<OnboardingDto, ApiError>({
    queryKey: ONBOARDING_KEY,
    queryFn: () => apiFetch<OnboardingDto>('/api/v1/onboarding'),
    refetchInterval: (q) =>
      watchAgent && !q.state.data?.agentConnected ? AGENT_POLL_MS : false,
  });
}

/** Step 4 without a saved key: what the user chose, kept in this browser only. */
export type ClaudeChoice = 'subscription' | 'skipped';
const CLAUDE_CHOICE_KEY = 'gx.onboarding.claude';

export function getClaudeChoice(): ClaudeChoice | null {
  try {
    const v = window.localStorage.getItem(CLAUDE_CHOICE_KEY);
    return v === 'subscription' || v === 'skipped' ? v : null;
  } catch {
    return null;
  }
}

export function setClaudeChoice(v: ClaudeChoice | null): void {
  try {
    if (v === null) window.localStorage.removeItem(CLAUDE_CHOICE_KEY);
    else window.localStorage.setItem(CLAUDE_CHOICE_KEY, v);
  } catch {
    // Storage blocked: the choice lasts for this page view only.
  }
}
