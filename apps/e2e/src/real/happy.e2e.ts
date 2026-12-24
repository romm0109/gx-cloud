import { runRepos, sliceRepos, slices } from '@graph-execution-cloud/db';
import { and, eq, isNotNull } from 'drizzle-orm';
import { expectRunEnd, runUuid } from '../db.js';
import { gate } from '../gate.js';
import { RunPage } from '../pages/index.js';
import { realEnv } from './env.js';
import { expect, OWNER_WAIT, test } from './fixture.js';
import type { RealStack } from './stack.js';

// The real tier: real GitHub, real Claude and Docker sandboxes (apps/e2e/README.md). It opens
// real pull requests and closes them after each test.
gate();
test.skip(!process.env.GX_E2E_REAL, 'Set GX_E2E_REAL=1 to run the real tier (see apps/e2e/README.md)');

// A missing variable fails the run while Playwright loads this file, before anything starts.
if (process.env.GX_E2E && process.env.GX_E2E_REAL) realEnv();

const MIN = 60_000;
/** Setting up, planning and building with real Claude take many minutes; the test has 60. */
const BUILD = 45 * MIN;

/** Unique per run, so titles and branches don't collide with old runs. */
const marker = () => `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;

/** A tiny PRD with every section the start check requires (as `prd()` in `src/scenario.ts`, without `gx-fake`). */
function realPrd(title: string, change: { goals: string[]; requirements: string[]; test: string[] }): string {
  return [
    `# ${title}`,
    '',
    '## Problem',
    'The e2e suite checks that gx Cloud builds a tiny change end to end.',
    '',
    '## Goals',
    ...change.goals.map((g, i) => `${i + 1}. ${g}`),
    '',
    '## Non-goals',
    'Anything not listed in the requirements. Keep every change as small as possible.',
    '',
    '## User stories',
    'As the owner of this repo, I want this tiny change, so that the e2e run has something to build.',
    '',
    '## Requirements',
    ...change.requirements.map((r) => `- ${r}`),
    '',
    '## Success criteria',
    'The change is in the pull request and nothing else changed.',
    '',
    '## Test plan',
    ...change.test.map((t, i) => `${i + 1}. ${t}`),
    '',
  ].join('\n');
}

const readmeLine = (repo: string, tag: string) =>
  `In ${repo}, add one line at the end of README.md: \`gx e2e ${tag}\`. Change nothing else.`;

/** The run's PRs, from its rows (the run's own and every slice's). */
async function runPrs(stack: RealStack, runId: string): Promise<Array<{ repo: string; number: number }>> {
  const id = runUuid(runId);
  const own = await stack.db
    .select({ repo: runRepos.fullName, number: runRepos.prNumber })
    .from(runRepos)
    .where(and(eq(runRepos.runId, id), isNotNull(runRepos.prNumber)));
  const sliced = await stack.db
    .select({ repo: runRepos.fullName, number: sliceRepos.prNumber })
    .from(sliceRepos)
    .innerJoin(slices, eq(slices.id, sliceRepos.sliceId))
    .innerJoin(runRepos, eq(runRepos.id, sliceRepos.runRepoId))
    .where(and(eq(slices.runId, id), isNotNull(sliceRepos.prNumber)));
  const seen = new Map<string, { repo: string; number: number }>();
  for (const pr of [...own, ...sliced]) seen.set(`${pr.repo}#${pr.number}`, { repo: pr.repo, number: pr.number! });
  return [...seen.values()];
}

const hrefOf = async (link: Awaited<ReturnType<RunPage['expectPrLink']>>) => (await link.getAttribute('href')) ?? '';
const prUrl = (repo: string) => new RegExp(`^https://github\\.com/${repo.replace(/[.]/g, '\\.')}/pull/\\d+$`);

test('A1 One-slice run with an API key (real)', async ({ page, stack, env, startRun }) => {
  const tag = marker();
  const title = `gx e2e A1 ${tag}`;
  const runId = await startRun({
    repos: [env.repo],
    prd: realPrd(title, {
      goals: ['README.md ends with the marker line.'],
      requirements: [readmeLine(env.repo, tag)],
      test: [`README.md's last line is \`gx e2e ${tag}\`.`],
    }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText(title);
  await run.expectStatus('Done', { timeout: BUILD });
  expect(await hrefOf(await run.expectPrLink(env.repo))).toMatch(prUrl(env.repo));
  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
});

test('A2 Sliced run: 2 parallel root slices and a child (real)', async ({ page, stack, env, account, startRun }) => {
  const tag = marker();
  const title = `gx e2e A2 ${tag}`;
  const runId = await startRun({
    repos: [env.repo],
    prd: realPrd(title, {
      goals: [
        'Part 1: a `greet` helper.',
        'Part 2: a README line, independent of part 1.',
        'Part 3: a `greetAll` helper that builds on part 1.',
      ],
      requirements: [
        `Part 1 (its own slice): add \`gx-e2e/greet-${tag}.js\` exporting \`greet(name)\`, which returns \`Hello, <name>!\`.`,
        `Part 2 (its own slice, independent of part 1): ${readmeLine(env.repo, tag)}`,
        `Part 3 (its own slice, a child of part 1, since it needs it): add \`gx-e2e/greet-all-${tag}.js\` exporting \`greetAll(names)\`, which returns \`names.map(greet)\` using part 1's \`greet\`.`,
        'Parts 1 and 2 can be built in parallel; part 3 starts from part 1. Each part is one small pull request.',
      ],
      test: [
        "`greet('Ada')` returns `Hello, Ada!`.",
        `README.md's last line is \`gx e2e ${tag}\`.`,
        "`greetAll(['Ada', 'Bob'])` returns `['Hello, Ada!', 'Hello, Bob!']`.",
      ],
    }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: true,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText(title);
  await run.expectStatus('Done', { timeout: BUILD });
  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });

  // The real planner decides the slices: at least 2 PRs, and one stacked on another's head.
  const prs = await runPrs(stack, runId);
  expect(prs.length, 'PRs the run opened').toBeGreaterThanOrEqual(2);
  const token = await stack.githubToken(account.email);
  const branches: Array<{ number: number; head: string; base: string }> = [];
  for (const pr of prs) {
    const res = await fetch(`https://api.github.com/repos/${pr.repo}/pulls/${pr.number}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` },
    });
    expect(res.ok, `GET ${pr.repo}#${pr.number}`).toBe(true);
    const body = (await res.json()) as { number: number; head: { ref: string }; base: { ref: string } };
    branches.push({ number: body.number, head: body.head.ref, base: body.base.ref });
  }
  const heads = new Set(branches.map((b) => b.head));
  expect(
    branches.filter((b) => heads.has(b.base)),
    `a PR based on another PR's head: ${JSON.stringify(branches)}`,
  ).not.toHaveLength(0);
});

test('A3 Multi-repo run (2 repos) (real)', async ({ page, stack, env, startRun }) => {
  const tag = marker();
  const title = `gx e2e A3 ${tag}`;
  const runId = await startRun({
    repos: [env.repo, env.repo2],
    prd: realPrd(title, {
      goals: ['README.md of both repos ends with the marker line.'],
      requirements: [readmeLine(env.repo, tag), readmeLine(env.repo2, tag)],
      test: [`README.md's last line is \`gx e2e ${tag}\` in ${env.repo} and in ${env.repo2}.`],
    }),
    provider: 'claude',
    accessMode: 'api_key',
    slicePrs: false,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText(title);
  await run.expectStatus('Done', { timeout: BUILD });
  for (const repo of [env.repo, env.repo2]) expect(await hrefOf(await run.expectPrLink(repo))).toMatch(prUrl(repo));
  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
});

// Last: `accessMode: 'subscription'` on `start_run` is enough (the saved API key stays, so A1–A3
// are unaffected); the owner signs in to Claude in the headed browser.
test('A4 Claude subscription run (real)', async ({ page, stack, env, startRun }) => {
  const tag = marker();
  const title = `gx e2e A4 ${tag}`;
  const runId = await startRun({
    repos: [env.repo],
    prd: realPrd(title, {
      goals: ['README.md ends with the marker line.'],
      requirements: [readmeLine(env.repo, tag)],
      test: [`README.md's last line is \`gx e2e ${tag}\`.`],
    }),
    provider: 'claude',
    accessMode: 'subscription',
    slicePrs: false,
  });

  const run = new RunPage(page);
  await run.goto(runId);
  await expect(run.title()).toHaveText(title);
  // The main sandbox starts (Docker) and opens the sign-in.
  await run.expectStatus('Waiting for sign-in', { timeout: 10 * MIN });
  expect(await run.signInLink()).toMatch(/^https:\/\//);
  console.log('Paste the Claude sign-in code in the browser');
  // The owner opens the link and pastes the code; then setup and planning run before building.
  await run.expectStatus('Running', { timeout: OWNER_WAIT + 10 * MIN });
  await run.expectStatus('Done', { timeout: BUILD });
  expect(await hrefOf(await run.expectPrLink(env.repo))).toMatch(prUrl(env.repo));
  await expectRunEnd(stack, runId, { status: 'done', endReason: null, refunded: false });
});
