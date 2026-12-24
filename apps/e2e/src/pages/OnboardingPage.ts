import { expect, type Page } from '@playwright/test';

/**
 * Onboarding (`/onboarding`) and Settings: connect the fake GitHub, choose repos, create the API
 * key a coding agent uses, and pick how runs reach Claude or Codex.
 */
export class OnboardingPage {
  constructor(private readonly page: Page) {}

  async goto(): Promise<void> {
    await this.page.goto('/onboarding');
    await expect(this.page.getByRole('progressbar', { name: 'Required steps done' })).toBeVisible();
  }

  /**
   * Connects GitHub and selects `repos`. The fake signs in at once as the test's account; on real
   * GitHub the owner may have to sign in and approve first, so the real tier passes a long
   * `timeout` for the page to come back to `/onboarding`.
   */
  async connectGitHub(repos: string[], opts: { timeout?: number } = {}): Promise<void> {
    const { page } = this;
    await page.getByRole('link', { name: 'Connect GitHub' }).click();
    // The path, not a query: GitHub's sign-in page carries the OAuth request in its query.
    await expect(page).toHaveURL(/^[^?#]*\/onboarding(?:[/?#]|$)/, opts);
    await page.getByRole('button', { name: 'Choose repos' }).click();
    const dialog = page.getByRole('dialog');
    for (const repo of repos) {
      // The box is checked once the selection is saved.
      const box = dialog.getByLabel(repo, { exact: true });
      await box.click();
      await expect(box).toBeChecked();
    }
    await dialog.getByRole('button', { name: 'Done' }).click();
    for (const repo of repos) await expect(page.getByText(repo, { exact: true })).toBeVisible();
  }

  /** Creates the API key (shown once) and returns it. */
  async createApiKey(): Promise<string> {
    const { page } = this;
    await page.getByRole('button', { name: /Create API key/ }).click();
    await expect(page.getByText(/Copy this key now/)).toBeVisible();
    const field = page.getByLabel('API key', { exact: true });
    await expect(field).toHaveValue(/^gx_/);
    return field.inputValue();
  }

  /** Claude through an Anthropic API key (the fake accepts `sk-ant-valid…`). */
  async saveAnthropicKey(key: string): Promise<void> {
    const { page } = this;
    await page.getByRole('radio', { name: /Anthropic API key/ }).check();
    await page.getByLabel('Anthropic API key', { exact: true }).fill(key);
    await page.getByRole('button', { name: 'Save key' }).click();
    await expect(page.getByText(/Key saved/)).toBeVisible();
  }

  /** Claude through the user's subscription: each run signs in. */
  async chooseClaudeSubscription(): Promise<void> {
    await this.page.getByRole('radio', { name: /Use my subscription/ }).check();
    await expect(this.page.getByRole('radio', { name: /Use my subscription/ })).toBeChecked();
  }

  /** Settings › AI access: saves an OpenAI key for Codex (the fake accepts `sk-valid…`). */
  async saveOpenAiKey(key: string): Promise<void> {
    const { page } = this;
    await page.goto('/settings#ai-access');
    // With no key saved yet, the field opens with Add key.
    const codex = page.getByRole('region', { name: 'AI access' }).getByRole('group', { name: 'Codex' });
    await expect(codex).toBeVisible();
    const add = codex.getByRole('button', { name: 'Add key' });
    if (await add.count()) await add.click();
    const input = page.getByLabel('OpenAI API key', { exact: true });
    await input.fill(key);
    // The Save key button of the same card.
    await input.locator('xpath=ancestor::*[.//button[normalize-space()="Save key"]][1]')
      .getByRole('button', { name: 'Save key' })
      .click();
    await expect(input).toBeHidden();
  }
}
