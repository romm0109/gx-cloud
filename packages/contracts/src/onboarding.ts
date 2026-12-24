import { z } from 'zod';

/** `GET /api/v1/onboarding`: the state of each onboarding step, from stored data only. */
export const OnboardingDto = z.object({
  github: z.object({
    connected: z.boolean(),
    login: z.string().nullable(),
    revoked: z.boolean(),
    /** The first 5 chosen repos (full names), in the order of `GET /repos`. */
    repos: z.array(z.string()),
    repoCount: z.number().int(),
  }),
  apiKeys: z.object({ count: z.number().int() }),
  /** An API key or a connected app of the user has called `POST /mcp`. */
  agentConnected: z.boolean(),
  /** A valid saved Anthropic key. The subscription choice is kept in the browser. */
  claudeAccess: z.literal('api_key').nullable(),
  /**
   * GitHub connected with a repo, and a key. An agent that connected by signing in needs no
   * key. The agent and Claude steps are optional.
   */
  done: z.boolean(),
});
export type OnboardingDto = z.infer<typeof OnboardingDto>;

/** How many repo names `OnboardingDto.github.repos` holds. */
export const ONBOARDING_REPO_PREVIEW = 5;
