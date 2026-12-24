import { readFileSync, existsSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';
import type { E2EUser } from '../gate.js';
import type { StackDirs } from '../stack.js';

/** What the sign-up needs from a stack (the fake or the real tier's): its email outbox. */
type OutboxStack = { dirs: Pick<StackDirs, 'outbox'> };

interface OutboxMail {
  to: string;
  subject: string;
  text: string;
}

/** The newest email to `to` in the stack's outbox file, or null. */
export function lastMailTo(stack: OutboxStack, to: string): OutboxMail | null {
  if (!existsSync(stack.dirs.outbox)) return null;
  const mails = readFileSync(stack.dirs.outbox, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as OutboxMail)
    .filter((m) => m.to === to);
  return mails.at(-1) ?? null;
}

/** The first link in a mail's text (the full stop after it isn't part of it). */
export const linkIn = (text: string) => /http\S+?(?=\.?\s|\.?$)/.exec(text)?.[0] ?? null;

/** Sign up through the dashboard, verify the email from the outbox, and log in. */
export class SignUpPage {
  constructor(
    private readonly page: Page,
    private readonly stack: OutboxStack,
  ) {}

  async signUp(user: E2EUser): Promise<void> {
    const { page } = this;
    await page.goto('/signup');
    await page.getByLabel('Email').fill(user.email);
    await page.getByLabel('Password').fill(user.password);
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();

    let link: string | null = null;
    await expect
      .poll(() => {
        const mail = lastMailTo(this.stack, user.email);
        link = mail ? linkIn(mail.text) : null;
        return link;
      }, { message: `the verification email to ${user.email}` })
      .not.toBeNull();
    await page.goto(link!);
    await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible();
    await page.getByRole('link', { name: 'Log in' }).click();
    await this.logIn(user);
  }

  async logIn(user: E2EUser): Promise<void> {
    const { page } = this;
    if (!page.url().endsWith('/login')) await page.goto('/login');
      // Wait for the login form: right after the "Log in" link is clicked, the
      // "Email verified" card (a region named "Email verified") can still be shown.
      await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
      await page.getByRole('textbox', { name: 'Email', exact: true
  }).fill(user.email);
      await page.getByLabel('Password', { exact: true }).fill(user.password);    await page.getByRole('button', { name: 'Log in' }).click();
    await expect(page).not.toHaveURL(/\/login$/);
  }
}
