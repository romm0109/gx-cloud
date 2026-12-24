import { expect, type Locator, type Page } from '@playwright/test';

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The run page (`/runs/:runId`). Every wait is on visible text or roles. */
export class RunPage {
  constructor(private readonly page: Page) {}

  async goto(runId: string): Promise<void> {
    await this.page.goto(`/runs/${runId}`);
    await expect(this.title()).toBeVisible();
  }

  title(): Locator {
    return this.page.getByRole('heading', { level: 1 });
  }

  /** The header row: the title and the run's status pill. */
  private header(): Locator {
    return this.title().locator('..');
  }

  /** The run's status pill reads `label` ("Running", "Done", "Partly done", …). */
  async expectStatus(label: string, opts: { timeout?: number } = {}): Promise<void> {
    await expect(this.header().getByText(label, { exact: true })).toBeVisible(opts);
  }

  slice(seq: number): Locator {
    return this.page.getByRole('article', { name: new RegExp(`^${seq}\\. `) });
  }

  /** Slice `seq`'s badge reads `label` ("Running", "Recovering", "Passed", "Failed", "Skipped", …). */
  async expectSlice(seq: number, label: string, opts: { timeout?: number } = {}): Promise<void> {
    await expect(this.slice(seq).getByText(label, { exact: true })).toBeVisible(opts);
  }

  /** The page says the run (or a slice) is recovering, with `text` ("Recovering", "Recovering slice 2", …). */
  async expectRecovering(text: string | RegExp = 'Recovering', opts: { timeout?: number } = {}): Promise<void> {
    await expect(this.page.getByText(text).first()).toBeVisible(opts);
  }

  /**
   * The Activity card has a line with `text`, anywhere in its history: it opens every line first
   * ("Show last 5", then "Show all N"), since only the latest one shows at first.
   */
  async expectActivity(text: string | RegExp, opts: { timeout?: number } = {}): Promise<void> {
    const region = this.page.getByRole('region', { name: 'Activity' });
    await expect(async () => {
      const more = region.getByRole('button', { name: /^Show (last|all) \d+$/ });
      if (await more.count()) await more.first().click();
      await expect(region.getByText(text).first()).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: opts.timeout ?? 30_000 });
  }

  /** The "Pull requests" card. */
  prSection(): Locator {
    return this.page.getByRole('region', { name: 'Pull requests' });
  }

  /** The PR links on the page, as `{ name, href }` (`acme/api pull request #1`). */
  async prLinks(): Promise<Array<{ name: string; href: string }>> {
    const links = this.prSection().getByRole('link', { name: /pull request #\d+/ });
    const out: Array<{ name: string; href: string }> = [];
    for (const link of await links.all())
      out.push({
        name: (await link.getAttribute('aria-label')) ?? (await link.innerText()),
        href: (await link.getAttribute('href')) ?? '',
      });
    return out;
  }

  /** Waits for a PR link of `repo` and returns it. */
  async expectPrLink(repo: string, opts: { timeout?: number } = {}): Promise<Locator> {
    const link = this.prSection()
      .getByRole('link', { name: new RegExp(`^${escape(repo)} pull request #\\d+$`) })
      .first();
    await expect(link).toBeVisible(opts);
    return link;
  }

  /** The end of the run says `text` (its state card). */
  async expectEndMessage(text: string | RegExp, opts: { timeout?: number } = {}): Promise<void> {
    await expect(this.page.getByText(text).first()).toBeVisible(opts);
  }

  // ── sign-in ────────────────────────────────────────────────

  /** The sign-in link's address, once the run shows it. */
  async signInLink(): Promise<string> {
    const link = this.page.getByRole('link', { name: /Open sign-in link/ });
    await expect(link).toBeVisible();
    return (await link.getAttribute('href')) ?? '';
  }

  /** Pastes the Claude sign-in code and submits it. */
  async submitSignInCode(code: string): Promise<void> {
    await this.page.getByLabel('Sign-in code').fill(code);
    await this.page.getByRole('button', { name: 'Submit code' }).click();
  }

  /** A Codex run's device code, as shown on the page. */
  async deviceCode(): Promise<string> {
    const field = this.page.getByLabel('Sign-in code');
    await expect(field).toHaveValue(/\S/);
    return field.inputValue();
  }

  // ── questions and approval ─────────────────────────────────

  /** Opens the open question, picks `option` and sends the answer. */
  async answerQuestion(option: string | RegExp): Promise<void> {
    const { page } = this;
    await page.getByRole('link', { name: 'Answer the question' }).click();
    await page.getByRole('radio', { name: option }).check();
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect(page.getByRole('button', { name: 'Send answer' })).toBeHidden();
  }

  async approveTasks(): Promise<void> {
    await this.page.getByRole('button', { name: 'Approve plan' }).click();
    await expect(this.page.getByRole('button', { name: 'Approve plan' })).toBeHidden();
  }

  async sendTaskFeedback(text: string): Promise<void> {
    await this.page.getByLabel(/Feedback for the planner/).fill(text);
    await this.page.getByRole('button', { name: 'Send feedback' }).click();
    await expect(this.page.getByText('Feedback sent. The planner is revising the tasks.')).toBeVisible();
  }

  // ── actions ────────────────────────────────────────────────

  /** Cancel run, then confirms. */
  async cancel(): Promise<void> {
    const { page } = this;
    await page.getByRole('button', { name: 'Cancel run' }).first().click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'Cancel run' }).click();
    await expect(dialog).toBeHidden();
  }

  /** Resume run; `confirm` answers "Resume anyway" when the page asks (usage not reset yet). */
  async resume(opts: { confirm?: boolean } = {}): Promise<void> {
    const { page } = this;
    await page.getByRole('button', { name: 'Resume run' }).click();
    if (opts.confirm) await page.getByRole('button', { name: 'Resume anyway' }).click();
    await expect(page.getByRole('button', { name: 'Resume run' })).toBeHidden();
  }

  /** The GitHub hold banner's Try again. */
  async tryAgainGitHub(): Promise<void> {
    await this.page.getByRole('region', { name: 'GitHub access' }).getByRole('button', { name: 'Try again' }).click();
  }

  /** Opens task `seq` and returns its attempt number ("Attempt 2 of 3"); 1 when none is shown. */
  async taskAttempt(seq: number): Promise<number> {
    const { page } = this;
    const runPath = new URL(page.url()).pathname.replace(/\/tasks\/\d+$/, '');
    await page.goto(`${runPath}/tasks/${seq}`);
    const attempt = page.getByText(/^Attempt \d+ of 3$/);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    const text = (await attempt.count()) ? await attempt.first().innerText() : 'Attempt 1 of 3';
    await page.goto(runPath);
    return Number(/Attempt (\d+)/.exec(text)![1]);
  }

  /** The run's compute line ("This run: 12 min"). */
  async computeText(): Promise<string> {
    const line = this.page.getByText(/^This run: /).first();
    await expect(line).toBeVisible();
    return line.innerText();
  }
}
