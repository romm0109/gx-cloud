import type { Page } from '@playwright/test';
import type { E2EUser } from './gate.js';
import { NewRunPage, OnboardingPage, SignUpPage } from './pages/index.js';
import type { Stack } from './stack.js';

/** A valid key for the fake Anthropic API (format: `sk-ant-` and 16+ more characters). */
export const VALID_ANTHROPIC_KEY = 'sk-ant-valid-e2e-0000000000000000';
/** A valid key for the fake OpenAI API. */
export const VALID_OPENAI_KEY = 'sk-valid-e2e-0000000000000000';

/**
 * Signs `user` up through the dashboard, connects GitHub with `repos`, creates an API key and
 * sets up Claude (`'api_key'`: the fake's valid key; `'subscription'`). Returns the run starter.
 */
export async function onboard(
  page: Page,
  stack: Stack,
  user: E2EUser,
  opts: { repos?: string[]; claude?: 'api_key' | 'subscription' } = {},
): Promise<NewRunPage> {
  await new SignUpPage(page, stack).signUp(user);
  const onboarding = new OnboardingPage(page);
  await onboarding.goto();
  await onboarding.connectGitHub(opts.repos ?? ['acme/api']);
  const apiKey = await onboarding.createApiKey();
  if ((opts.claude ?? 'api_key') === 'api_key') await onboarding.saveAnthropicKey(VALID_ANTHROPIC_KEY);
  else await onboarding.chooseClaudeSubscription();
  return new NewRunPage(stack, apiKey);
}
