import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { questions, sandboxes, slices } from '@graph-execution-cloud/db';
import { FAKE_CLAUDE_LOGIN } from '@graph-execution-cloud/testing';
import { expect, type Locator } from '@playwright/test';
import { and, asc, eq } from 'drizzle-orm';
import { runUuid } from '../db.js';
import type { RunPage } from '../pages/index.js';
import { prd, type FakeScenarioInput } from '../scenario.js';
import type { Stack } from '../stack.js';

/** The run's `slice` sandboxes, with their slice's seq, oldest first. */
export async function sliceSandboxes(stack: Stack, runId: string) {
  return stack.db
    .select({ seq: slices.seq, status: sandboxes.status, destroyedAt: sandboxes.destroyedAt })
    .from(sandboxes)
    .innerJoin(slices, eq(slices.id, sandboxes.sliceId))
    .where(and(eq(sandboxes.runId, runUuid(runId)), eq(sandboxes.job, 'slice')))
    .orderBy(asc(sandboxes.createdAt));
}

/** The seqs of the slices whose sandbox is alive right now (not destroyed, not lost). */
export async function liveSliceSandboxSeqs(stack: Stack, runId: string): Promise<number[]> {
  const rows = await sliceSandboxes(stack, runId);
  return rows
    .filter((r) => r.destroyedAt === null && r.status !== 'destroyed' && r.status !== 'lost')
    .map((r) => r.seq)
    .sort((a, b) => a - b);
}

/** Every sandbox row of the run, whatever its job. */
export function sandboxRows(stack: Stack, runId: string) {
  return stack.db
    .select({ job: sandboxes.job, status: sandboxes.status })
    .from(sandboxes)
    .where(eq(sandboxes.runId, runUuid(runId)));
}

/** The run's approval questions, oldest first. */
export function approvalQuestions(stack: Stack, runId: string) {
  return stack.db
    .select({ status: questions.status, prompt: questions.prompt })
    .from(questions)
    .where(and(eq(questions.runId, runUuid(runId)), eq(questions.kind, 'approval')))
    .orderBy(asc(questions.createdAt));
}

/** The `/v1/messages` calls the fake Anthropic API got with the fake Claude login as Bearer token (relayed). */
export function relayedClaudeCalls(stack: Stack): number {
  return stack.anthropic.requests.filter(
    (r) => r.path.endsWith('/v1/messages') && r.authToken === FAKE_CLAUDE_LOGIN,
  ).length;
}

/**
 * Finishes a fake Codex sign-in: the runner waits for `<FAKE_SIGN_IN_DIR>/<runId>.done`, with the
 * run id it put in the sign-in link (`…&run=<runId>`).
 */
export function finishCodexSignIn(stack: Stack, signInLink: string): void {
  const runId = new URL(signInLink).searchParams.get('run');
  if (!runId) throw new Error(`No run in the sign-in link ${signInLink}`);
  writeFileSync(join(stack.dirs.fakeSignIn, `${runId}.done`), '');
}

/** A PRD whose Test plan has one `###` scenario per title (the fake planner makes one case of each). */
export function prdWithTestPlan(title: string, fake: FakeScenarioInput, scenarios: string[]): string {
  const plan = scenarios.map((s) => `### ${s}\n1. Try it.\n- Expected: it works.\n`).join('\n');
  return prd(title, fake).replace(/## Test plan\n[\s\S]*$/, `## Test plan\n\n${plan}`);
}

/** Slice `seq`'s PR link for `repo`, once the page shows it. */
export async function slicePrLink(run: RunPage, seq: number, repo: string): Promise<Locator> {
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const link = run
    .slice(seq)
    .getByRole('link', { name: new RegExp(`^${escaped} pull request #\\d+$`) });
  await expect(link).toBeVisible({ timeout: 4 * 60_000 });
  return link;
}

/** The PR number a PR link points at. */
export async function prNumberOf(link: Locator): Promise<number> {
  const href = (await link.getAttribute('href')) ?? '';
  const match = /\/pull\/(\d+)$/.exec(href);
  if (!match) throw new Error(`Not a PR link: ${href}`);
  return Number(match[1]);
}
