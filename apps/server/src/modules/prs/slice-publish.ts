import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  gitHostText,
  JOINT_REPO,
  TestPlanCaseResult,
  type FinishedSliceRepo,
  type FinishReason,
} from '@graph-execution-cloud/contracts';
import {
  githubConnections,
  runRepos,
  runs,
  sliceRepos,
  slices,
  withTx,
  type Tx,
} from '@graph-execution-cloud/db';
import { redact, toApiId } from '@graph-execution-cloud/shared';
import { and, asc, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { gitWebUrl } from '../../config.js';
import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { opsAlert } from '../../lib/ops-alert.js';
import type { JobHandler } from '../../worker/jobs.js';
import { handleGitHubRevoked } from '../github/revocation.js';
import { getGitHubToken } from '../github/service.js';
import { prDemoGifUrl, prDemoVideos } from '../media/url.js';
import { getRepoSecrets } from '../repos/service.js';
import { notify } from '../notifications/service.js';
import { appendProgress, endRun } from '../runs/service.js';
import { cancelEndReason, type CancelReason } from '../runs/cancel-reason.js';
import { slicesLeft } from '../sandboxes/slice-jobs.js';
import { holdRunForGitHub } from './github-hold.js';
import { markRepoAccessLost } from './repo-access-lost.js';
import { isGitHubTransient, repoAccessLost } from './github-errors.js';
import {
  buildPrDescription,
  endedPrNote,
  PR_BODY_LIMIT,
  prTitle,
  separateNoteOf,
  separatePrNote,
  sliceTitle,
  stackSection,
  type PrDemo,
  type PrDescriptionData,
  type PrSlice,
  type PrStackEntry,
} from './description.js';
import { bundleFromCheckpoint } from './checkpoint-bundle.js';
import { filterTree, type RemovedFile } from './filter.js';
import {
  commitTree,
  fetchBranch,
  fetchBundle,
  fetchCommit,
  git,
  hasObject,
  initRepo,
  pushBranch,
  remoteBranchSha,
  writeFilteredTree,
  type TreeEntry,
} from './git.js';
import {
  COMMITTER,
  isRevoked,
  loadRunData,
  madeByGx,
  sameContent,
  plural,
  toPrTask,
  type RunData,
  type RunRepoRow,
} from './jobs.js';

/**
 * Publishing a run's PRs (run redesign R8, R12): every run is a sliced build with at least one
 * slice, and each slice publishes on its own (`publish_slice`, `publishSlice`) from the code bundle
 * its build stored (`slice_repos.bundle_key`), in the run's publish queue (`publish:<runId>`), so a
 * parent always comes before its children:
 * - a passed slice: its branch is pushed and its **Ready** PR opened as soon as it passed;
 * - a failed (or unfinished) slice with merged tasks: one **draft** PR with those tasks and why it
 *   isn't done;
 * - a skipped slice: no PR. It stays listed in the Stack section, and the run's last PR says why.
 * A one-slice run is a plain run: branch `gx/<run-id>`, no slice wording, no Stack section. A
 * sliced run's slice branch is `gx/<run-id>-s<seq>`, stacked on its parent slice's branch (or on
 * the base for a root). After each open, every other PR's Stack section is written again.
 * `slice_repos.publish_state` is the only publishing state; `settlePublishedRun` ends the run once
 * no slice is left to build and nothing is left to publish.
 */

type SliceRow = typeof slices.$inferSelect;
type SliceRepoRow = typeof sliceRepos.$inferSelect;

interface Published {
  sliceRepo: SliceRepoRow;
  repo: RunRepoRow;
  slice: SliceRow;
  info: FinishedSliceRepo;
  removed: RemovedFile[];
  /** The parent slice this PR targets, when it targets a slice branch. */
  parentSeq: number | null;
  /** Why it is a separate PR, first in its description (`separateNoteOf`). */
  separateNote?: string | null;
}

/** The slice's ancestors, nearest first. */
function ancestors(rows: SliceRow[], slice: SliceRow): SliceRow[] {
  const byId = new Map(rows.map((s) => [s.id, s]));
  const out: SliceRow[] = [];
  for (let p = slice.parentSliceId; p && !out.some((s) => s.id === p);) {
    const parent = byId.get(p);
    if (!parent) break;
    out.push(parent);
    p = parent.parentSliceId;
  }
  return out;
}

/** The run's slices as a tree, depth first in `seq` order, with each one's depth. */
function forest(rows: SliceRow[]): { slice: SliceRow; depth: number }[] {
  const out: { slice: SliceRow; depth: number }[] = [];
  const known = new Set(rows.map((s) => s.id));
  const walk = (parent: string | null, depth: number) => {
    for (const s of rows
      .filter((r) =>
        parent === null
          ? r.parentSliceId === null || !known.has(r.parentSliceId)
          : r.parentSliceId === parent,
      )
      .sort((a, b) => a.seq - b.seq)) {
      if (out.some((o) => o.slice.id === s.id)) continue;
      out.push({ slice: s, depth });
      walk(s.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

function commitMessage(
  data: RunData,
  repo: RunRepoRow,
  slice: SliceRow,
  count: number,
): string {
  const done = data.tasks.filter(
    (t) =>
      t.runRepoId === repo.id && t.sliceId === slice.id && t.state === 'merged',
  );
  const lines = done.map((t) => `- #${t.seq} ${t.title}`);
  return `${sliceTitle(data.run.title, { seq: slice.seq, count, title: slice.title })}\n\n${lines.length > 0 ? lines.join('\n') : '- Setup only'}\n`;
}

/** The filtered tree of `head` against `base` (the `filterTree` rules). */
async function filteredTree(
  dir: string,
  input: {
    head: string;
    base: string;
    secrets: string[];
    index: string;
  },
): Promise<{ tree: string; removed: RemovedFile[] }> {
  const { removed, base: baseEntries } = await filterTree(dir, {
    head: input.head,
    base: input.base,
    secrets: input.secrets,
  });
  const onBase = new Map<string, TreeEntry>(
    baseEntries.map((e) => [e.path, e]),
  );
  const restore = removed
    .map((r) => onBase.get(r.path))
    .filter((e): e is TreeEntry => Boolean(e));
  const drop = removed.filter((r) => !onBase.has(r.path)).map((r) => r.path);
  const tree = await writeFilteredTree(
    dir,
    input.head,
    input.index,
    drop,
    restore,
  );
  return { tree, removed };
}

/**
 * The slice's own demo for its PRs (stacked-slices PRD §7.7): only a `passed` slice has one, the
 * one its `demo_finished` stored (recorded, or skipped with its reason).
 */
function sliceDemo(deps: Deps, slice: SliceRow): PrDemo | null {
  if (slice.state !== 'passed' || !slice.demo) return null;
  const gifUrl =
    slice.demo.gifKey && slice.demoGifToken
      ? prDemoGifUrl(deps.config, slice.demoGifToken)
      : null;
  return {
    view: slice.demo,
    gifUrl,
    videos: prDemoVideos(deps.config, slice.demoGifToken, slice.demo.videos),
  };
}

/**
 * The branch name inside a slice's bundle: the runner's own `<run branch>-s<seq>`, whatever the
 * published branch is (a one-slice run publishes on `gx/<run>`).
 */
const bundleRefOf = (repo: { headBranch: string }, seq: number): string =>
  `${repo.headBranch}-s${seq}`;

/**
 * Why a slice that didn't pass isn't done, from the run: why its cancel was requested (the user,
 * or the AI provider: `ai_unavailable`), or the run's end reason.
 */
const runReasonOf = (
  data: Pick<RunData, 'run' | 'cancelReason'>,
): FinishReason | CancelReason | null =>
  data.run.cancelRequestedAt !== null
    ? (data.cancelReason ?? 'user_cancelled')
    : ((data.run.endReason as FinishReason | null) ?? null);

/**
 * "Skipped: slice <n> (<title>), because slice <parent> failed." for each skipped slice of the
 * run, for its last PR's description. None on a one-slice run.
 */
function skippedLines(sliceRows: SliceRow[]): string[] {
  return sliceRows
    .filter((s) => s.state === 'skipped')
    .map((s) => {
      const failed = ancestors(sliceRows, s).find((a) => a.state === 'failed');
      const why = failed
        ? `because slice ${failed.seq} failed`
        : 'because the run stopped before it started';
      return `Skipped: slice ${s.seq} (${s.title}), ${why}.`;
    });
}

/** A slice PR's description (`buildPrDescription` with the slice's Stack, tasks and cases). */
function sliceBody(
  deps: Deps,
  data: RunData,
  sliceRows: SliceRow[],
  srRows: SliceRepoRow[],
  p: Published,
  runReason: FinishReason | CancelReason | null,
  skipped: string[],
): string {
  const { repo, slice, info } = p;
  // A passed slice's PR is done, even when the run was cancelled or ended partial (run-retry PRD
  // §7.8); a failed slice's is a draft with why.
  const done = slice.state === 'passed';
  const repoName = new Map(data.repos.map((r) => [r.id, r.fullName]));
  const sliceData = sliceStackData(data, sliceRows, srRows, p);
  const ownTasks = data.tasks.filter((t) => t.sliceId === slice.id);
  const ownSeqs = new Set(ownTasks.map((t) => t.seq));
  const sr = srRows.find((r) => r.id === p.sliceRepo.id);
  const otherRepos = srRows.filter(
    (r) => r.sliceId === slice.id && r.runRepoId !== repo.id,
  );
  const runUrl = `${deps.config.APP_URL.replace(/\/$/, '')}/runs/${data.apiId}`;
  const cases =
    info.testCases ??
    (data.run.testPlan?.cases ?? []).filter((c) => c.slice === slice.seq);
  const d: PrDescriptionData = {
    title: data.run.title,
    prd: data.run.prdText ?? '',
    outcome: done ? 'done' : 'partial',
    reason: done ? null : runReason,
    repo: repo.fullName,
    tasks: ownTasks.filter((t) => t.runRepoId === repo.id).map(toPrTask),
    missing: ownTasks
      .filter((t) => t.runRepoId === repo.id && t.state !== 'merged')
      .map(toPrTask),
    decisions: data.decisions.filter(
      (x) => x.taskSeq !== null && ownSeqs.has(x.taskSeq),
    ),
    unanswered: data.unanswered.filter((q) =>
      q.droppedSeqs.some((s) => ownSeqs.has(s)),
    ),
    baselineFailures: repo.baselineFailures,
    removed: p.removed,
    setupFileAdded: info.setupFileAdded,
    demo: sliceDemo(deps, slice),
    demoFile: null,
    reviews: sr?.reviewResults ?? repo.reviewResults ?? null,
    related: otherRepos.map((r) => ({
      repo: repoName.get(r.runRepoId) ?? r.runRepoId,
      url: r.prUrl,
      number: r.prNumber,
    })),
    noChanges: [],
    runUrl,
    testPlan: cases.filter(
      (c) => c.repo === repo.fullName || c.repo === JOINT_REPO,
    ),
    // Why it isn't done: the repo's own reason (a failing case), else the slice's.
    notDoneReasons: sr?.notDoneReason
      ? [`${repo.fullName}: ${sr.notDoneReason}`]
      : !done && slice.failureReason
        ? [slice.failureReason]
        : [],
    skipped,
    separateNote: p.separateNote,
    // A one-slice run is a plain run: no Stack, no slice wording.
    slice: sliceRows.length === 1 ? null : sliceData,
    agent: {
      provider: data.run.provider,
      strongModel: data.run.strongModel,
      lightModel: data.run.lightModel,
    },
  };
  return buildPrDescription(d);
}

/** A slice PR's Stack data: the whole forest with each slice's PRs, and how this one merges. */
function sliceStackData(
  data: RunData,
  sliceRows: SliceRow[],
  srRows: SliceRepoRow[],
  p: Published,
): PrSlice {
  const { repo, slice } = p;
  const repoName = new Map(data.repos.map((r) => [r.id, r.fullName]));
  const stack: PrStackEntry[] = forest(sliceRows).map(({ slice: s, depth }) => {
    const prs = srRows.filter(
      (r) => r.sliceId === s.id && r.prNumber !== null && r.prUrl !== null,
    );
    const here = prs.find((r) => r.runRepoId === repo.id);
    return {
      seq: s.seq,
      title: s.title,
      depth,
      state: s.state,
      pr: here
        ? {
            number: here.prNumber!,
            url: here.prUrl!,
            draft: here.prState === 'draft',
          }
        : null,
      otherPrs: prs
        .filter((r) => r.runRepoId !== repo.id)
        .map((r) => ({
          repo: repoName.get(r.runRepoId) ?? r.runRepoId,
          number: r.prNumber!,
          url: r.prUrl!,
          draft: r.prState === 'draft',
        })),
    };
  });
  const parentSr =
    p.parentSeq === null
      ? null
      : srRows.find(
          (r) =>
            r.runRepoId === repo.id &&
            r.sliceId === sliceRows.find((s) => s.seq === p.parentSeq)?.id,
        );
  const sliceData: PrSlice = {
    seq: slice.seq,
    count: sliceRows.length,
    title: slice.title,
    summary: slice.summary,
    stack,
    baseBranch: repo.baseBranch,
    headBranch: p.sliceRepo.headBranch,
    parent:
      parentSr && parentSr.prNumber !== null
        ? { number: parentSr.prNumber, branch: parentSr.headBranch }
        : null,
  };
  return sliceData;
}

/**
 * The description with its `## Stack` section (up to the next `## ` heading or `> ` note) replaced
 * by `stack`, or put first when it has none.
 */
export function withStackSection(body: string, stack: string[]): string {
  // A separate PR's note stays first.
  const note = separateNoteOf(body);
  if (note)
    return `${note}\n\n${withStackSection(body.slice(note.length + 2), stack)}`;
  const section = stack.join('\n');
  if (!body.startsWith('## Stack\n')) return `${section}\n\n${body}`;
  const next = /\n(## |> )/.exec(body.slice('## Stack\n'.length));
  if (!next) return `${section}\n`;
  return `${section}\n\n${body.slice('## Stack\n'.length + next.index + 1)}`;
}

/* ---------------- publish_slice (run-retry PRD §7.8) ---------------- */

/** The queue of a run's publish jobs: they run one at a time, in order. */
export const publishQueue = (runId: string) => `publish:${runId}`;

export interface PublishSlicePayload {
  runId: string;
  sliceSeq: number;
  /** A retry's due time on `deps.clock` (ISO); the job itself is queued on real time. */
  dueAt?: string;
}

/**
 * Runs every queued `publish_slice` retry whose `dueAt` passed on `deps.clock` now (the
 * watchdog, every minute). Retries are queued on the database's real time, so without this an
 * advance of the dev clock wouldn't bring them closer; in production the two clocks agree and
 * this only runs a retry up to a minute early or late.
 */
export async function runDuePublishRetries(
  deps: Pick<Deps, 'pool' | 'clock'>,
): Promise<number> {
  const { rowCount } = await deps.pool.query(
    `update graphile_worker._private_jobs j set run_at = now()
     from graphile_worker._private_tasks t
     where t.id = j.task_id and t.identifier = 'publish_slice'
       and j.locked_at is null and j.run_at > now()
       and j.payload->>'dueAt' is not null
       and (j.payload->>'dueAt')::timestamptz <= $1::timestamptz`,
    [deps.clock.now().toISOString()],
  );
  return rowCount ?? 0;
}

/** Queues `publish_slice` for the slice in the run's publish queue (one job per slice at a time). */
export async function queuePublishSlice(
  tx: Tx,
  deps: Pick<Deps, 'jobs'>,
  runId: string,
  sliceSeq: number,
  jobKey = `publish_slice:${runId}:${sliceSeq}`,
): Promise<void> {
  await deps.jobs.add(
    tx,
    'publish_slice',
    { runId, sliceSeq } satisfies PublishSlicePayload,
    {
      jobKey,
      queueName: publishQueue(runId),
      maxAttempts: PUBLISH_SLICE_ATTEMPTS,
    },
  );
}

/** How many times `publish_slice` tries before the slice repo is `failed`. */
export const PUBLISH_SLICE_ATTEMPTS = 5;

/** A slice repo's result as `slice_ready` stored it on its row, with the slice's own verdicts. */
function infoFromRow(sliceSeq: number, sr: SliceRepoRow): FinishedSliceRepo {
  const cases = (Array.isArray(sr.testCases) ? sr.testCases : []).flatMap(
    (c) => {
      const p = TestPlanCaseResult.safeParse(c);
      return p.success ? [p.data] : [];
    },
  );
  return {
    sliceSeq,
    runRepoId: sr.runRepoId,
    bundleKey: sr.bundleKey,
    setupFileAdded: sr.setupFileAdded,
    ...(sr.finalBaseSha ? { finalBaseSha: sr.finalBaseSha } : {}),
    ...(cases.length > 0 ? { testCases: cases } : {}),
  };
}

/** The slice whose branch the row's PR targets in its repo (its `base_ref`), or null (the base). */
function parentSeqOf(
  sliceRows: SliceRow[],
  srRows: SliceRepoRow[],
  sr: SliceRepoRow,
): number | null {
  const parent = srRows.find(
    (r) =>
      r.runRepoId === sr.runRepoId &&
      r.id !== sr.id &&
      r.headBranch === sr.baseRef,
  );
  return parent
    ? (sliceRows.find((s) => s.id === parent.sliceId)?.seq ?? null)
    : null;
}

/** Whether the slice repo's branch is on GitHub as gx published it (one by one, or by an earlier run). */
const isPublishedRow = (r: SliceRepoRow) =>
  r.publishState === 'published' ||
  (r.publishState === null && r.pushedSha !== null);

/** Every published slice PR's Stack section written again (the rest of each description stays). */
export async function rewriteStackSections(
  deps: Deps,
  data: RunData,
  token: string,
): Promise<number> {
  const sliceRows = await deps.db
    .select()
    .from(slices)
    .where(eq(slices.runId, data.run.id))
    .orderBy(asc(slices.seq));
  // A one-slice run has no Stack section to keep.
  if (sliceRows.length <= 1) return 0;
  const srRows = await deps.db
    .select()
    .from(sliceRepos)
    .where(
      inArray(
        sliceRepos.sliceId,
        sliceRows.map((s) => s.id),
      ),
    );
  let updated = 0;
  for (const sr of srRows) {
    if (sr.prNumber === null || !isPublishedRow(sr)) continue;
    const repo = data.repos.find((r) => r.id === sr.runRepoId);
    const slice = sliceRows.find((s) => s.id === sr.sliceId);
    if (!repo || !slice) continue;
    const body = await deps.github.getPullRequestBody(token, {
      fullName: repo.fullName,
      number: sr.prNumber,
    });
    if (body === null) continue;
    const p: Published = {
      sliceRepo: sr,
      repo,
      slice,
      info: infoFromRow(slice.seq, sr),
      removed: [],
      parentSeq: parentSeqOf(sliceRows, srRows, sr),
    };
    const next = withStackSection(
      body,
      stackSection(sliceStackData(data, sliceRows, srRows, p)),
    );
    // Too long for GitHub (the user added a lot to it): the section stays as it was.
    if (next === body || next.length > PR_BODY_LIMIT) continue;
    await deps.github.updatePullRequest(token, {
      fullName: repo.fullName,
      number: sr.prNumber,
      body: next,
    });
    updated++;
  }
  return updated;
}

/** The slice repos' `publish_state` (and why it failed), for the rows not published yet. */
async function markSliceRepos(
  deps: Deps,
  ids: string[],
  state: 'waiting_for_github' | 'retrying' | 'failed',
  error: string | null,
): Promise<void> {
  if (ids.length === 0) return;
  await deps.db
    .update(sliceRepos)
    .set({ publishState: state, publishError: error })
    .where(
      and(
        inArray(sliceRepos.id, ids),
        ne(sliceRepos.publishState, 'published'),
      ),
    );
}

/**
 * A 401 while publishing a slice (run-retry PRD §7.10): the connection shows `revoked` (and the
 * user is told), `runs.github_blocked_at` is set (hold reason `github_revoked`) and the slice
 * repos are `blocked`. The run goes on; reconnecting GitHub (`resume_publishing`) queues the slice
 * again. With `lost` (a 404 for the repo or a 403 for push access, R4.5) the same, but the hold
 * reason is `repo_access_lost` with the repo's name and the connection stays connected: **Try
 * again** or the hourly `check_repo_access` queue the slice again once the access is back.
 */
async function blockSlice(
  deps: Deps,
  run: Pick<typeof runs.$inferSelect, 'id' | 'userId'>,
  ids: string[],
  lost?: { repo: string },
): Promise<void> {
  await withTx(deps.db, async (tx) => {
    // The run's own `github_needed` goes out once it waits for GitHub (`holdRunForGitHub`).
    // A revoked connection wins over a lost repo (`markRepoAccessLost`): reconnecting comes first.
    if (lost) await markRepoAccessLost(tx, run.id, lost.repo, deps.clock.now());
    else {
      await handleGitHubRevoked(tx, deps, run.userId, { notify: false });
      await tx
        .update(runs)
        .set({
          githubBlockedAt: deps.clock.now(),
          githubHoldReason: 'github_revoked',
          githubHoldRepo: null,
        })
        .where(eq(runs.id, run.id));
    }
    await tx
      .update(sliceRepos)
      .set({
        publishState: 'waiting_for_github',
        publishError: null,
        publishFailingSince: null,
        publishRetries: 0,
      })
      .where(
        and(
          inArray(sliceRepos.id, ids),
          ne(sliceRepos.publishState, 'published'),
        ),
      );
  });
  deps.logger.info(
    { runId: run.id, sliceRepos: ids.length, repo: lost?.repo },
    lost
      ? 'publish_slice: lost access to the repo'
      : 'publish_slice: GitHub access was revoked',
  );
}

/**
 * Pushes one slice's branch in one repo and opens (or updates) its PR: Ready when the slice
 * passed, a draft with why when it didn't. Returns false when an ancestor slice that changed this
 * repo isn't published yet: the slice repo stays `pending` and the ancestor's job queues this one
 * again once it published. A one-slice run's PR is a plain run's: its branch is `gx/<run-id>`
 * (`slice_repos.head_branch`), its title the run's, and it is also kept on the run repo. A PR the
 * user merged or closed is never pushed to again: the slice's new work goes to the next free
 * `<branch>-<n>` with a new PR.
 */
async function publishSliceRepo(
  deps: Deps,
  input: {
    workRoot: string;
    data: RunData;
    sliceRows: SliceRow[];
    srRows: SliceRepoRow[];
    slice: SliceRow;
    sr: SliceRepoRow;
    repo: RunRepoRow;
    token: string;
    author: { name: string; email: string };
    date: Date;
  },
): Promise<{
  number: number;
  url: string;
  draft: boolean;
  opened: boolean;
  merged: boolean;
} | null> {
  const { data, sliceRows, srRows, slice, repo, token } = input;
  let { sr } = input;
  const runId = data.run.id;
  const count = sliceRows.length;
  const prOf = async (r: SliceRepoRow) =>
    r.prNumber === null
      ? null
      : deps.github.getPullRequest(token, {
          fullName: repo.fullName,
          number: r.prNumber,
        });
  // What it stacks on: the nearest ancestor published in this repo, else the base. An ancestor
  // with changes here that isn't published yet holds it back. Its PR targets the nearest one whose
  // PR is still open: a merged or closed PR's branch goes nowhere any more.
  let parent: SliceRow | null = null;
  let parentSr: SliceRepoRow | null = null;
  let target: { slice: SliceRow; sr: SliceRepoRow } | null = null;
  for (const a of ancestors(sliceRows, slice)) {
    const r = srRows.find((x) => x.sliceId === a.id && x.runRepoId === repo.id);
    if (!r) continue;
    if (isPublishedRow(r)) {
      parent ??= a;
      parentSr ??= r;
      const pr = await prOf(r);
      if (pr && pr.state !== 'open') continue;
      target = { slice: a, sr: r };
      break;
    }
    if (
      parentSr === null &&
      r.bundleKey !== null &&
      r.publishState !== 'failed'
    ) {
      deps.logger.info(
        { runId, repo: repo.fullName, slice: slice.seq, parent: a.seq },
        'publish_slice: waits for its parent slice to be published',
      );
      return null;
    }
  }
  let secrets = repo.repoId
    ? Object.values(await getRepoSecrets(deps.db, repo.repoId, deps.crypto))
    : [];
  try {
    const dir = join(input.workRoot, `${repo.id}-s${slice.seq}`);
    await rm(dir, { recursive: true, force: true });
    await initRepo(dir);
    const url = deps.github.gitUrl(repo.fullName);
    await fetchBranch(dir, url, repo.baseBranch, token);
    const finalBase = sr.finalBaseSha ?? repo.baseSha;
    for (const sha of new Set([repo.baseSha, finalBase]))
      if (!(await hasObject(dir, `${sha}^{commit}`)))
        await fetchCommit(dir, url, sha, token);
    const bundle = await deps.store.get(sr.bundleKey!);
    if (!bundle)
      throw new Error(
        `The bundle of ${repo.fullName} is missing (${sr.bundleKey})`,
      );
    const file = join(input.workRoot, `${repo.id}-s${slice.seq}.bundle`);
    await writeFile(file, bundle);
    // The ref inside the bundle is the runner's `<run branch>-s<seq>`, even for one slice.
    const head = await fetchBundle(dir, file, bundleRefOf(repo, slice.seq));

    let parentCommit = finalBase;
    if (parentSr) {
      const sha = parentSr.pushedSha!;
      if (!(await hasObject(dir, `${sha}^{commit}`)))
        await fetchBranch(dir, url, parentSr.headBranch, token).catch(
          () => undefined,
        );
      if (!(await hasObject(dir, `${sha}^{commit}`)))
        await fetchCommit(dir, url, sha, token).catch(() => undefined);
      if (await hasObject(dir, `${sha}^{commit}`)) parentCommit = sha;
      else {
        deps.logger.warn(
          { runId, repo: repo.fullName, slice: slice.seq, parent: parent!.seq },
          'the parent slice’s published commit is gone, the slice stacks on the base',
        );
        parent = null;
        parentSr = null;
        target = null;
      }
    }
    const { tree, removed } = await filteredTree(dir, {
      head,
      base: parentCommit,
      secrets,
      index: join(input.workRoot, `${repo.id}-s${slice.seq}.index`),
    });
    // A branch gx pushed before (a slice sent again) is fast-forwarded, merging in
    // what it stacks on now when that changed. A commit gx Cloud didn't make (someone pushed) is
    // never overwritten: the slice moves to the next free `<branch>-<n>` with a new PR, and the
    // old branch and its PR stay as they are.
    const nextBranch = async () => {
      const stem = count === 1 ? repo.headBranch : bundleRefOf(repo, slice.seq);
      for (let n = 2; ; n++) {
        const next = `${stem}-${n}`;
        if (
          next !== sr.headBranch &&
          !(await remoteBranchSha(dir, url, next, token))
        )
          return next;
      }
    };
    const current = await prOf(sr);
    let separateNote = current
      ? separateNoteOf(current.body)
      : sr.replacedBranch !== null
        ? separatePrNote(sr.replacedBranch)
        : null;
    // Its PR was merged or closed: new work pushed to that branch would be in no open PR.
    const ended = current && current.state !== 'open' ? current.state : null;
    // Whether the slice already moved off that PR's branch (a publish tried again).
    const moved = ended !== null && sr.headBranch !== current!.head;
    let prHead =
      ended && !moved
        ? null
        : await remoteBranchSha(dir, url, sr.headBranch, token);
    if (prHead) {
      await fetchBranch(dir, url, sr.headBranch, token);
      if (!(await madeByGx(dir, prHead))) {
        const old = sr.headBranch;
        const next = await nextBranch();
        const set = {
          headBranch: next,
          replacedBranch: old,
          prNumber: null,
          prUrl: null,
          prState: null,
        };
        await deps.db
          .update(sliceRepos)
          .set(set)
          .where(eq(sliceRepos.id, sr.id));
        deps.logger.warn(
          { runId, repo: repo.fullName, slice: slice.seq, branch: old, next },
          'publish_slice: someone else pushed to the branch, publishing a separate pull request',
        );
        sr = { ...sr, ...set };
        prHead = null;
        separateNote = separatePrNote(old);
      }
    }
    // Whether the merged PR already has all of the slice's work: it stays the slice's PR.
    let allMerged = false;
    if (ended && sr.prNumber !== null) {
      separateNote = endedPrNote(sr.prNumber, ended);
      // The new branch goes on from what gx pushed for that PR, so a merged PR's changes aren't
      // proposed again.
      if (!prHead && sr.pushedSha) {
        if (!(await hasObject(dir, `${sr.pushedSha}^{commit}`)))
          await fetchCommit(dir, url, sr.pushedSha, token).catch(
            () => undefined,
          );
        if (await hasObject(dir, `${sr.pushedSha}^{commit}`))
          prHead = sr.pushedSha;
      }
      if (!moved) {
        allMerged =
          ended === 'merged' &&
          prHead !== null &&
          (
            await git(['rev-parse', `${prHead}^{tree}`], { cwd: dir })
          ).trim() === tree;
        if (!allMerged) {
          const old = sr.headBranch;
          // The old PR stays on the row until the new one is open, so a retry knows why it moved.
          const set = { headBranch: await nextBranch(), replacedBranch: old };
          await deps.db
            .update(sliceRepos)
            .set(set)
            .where(eq(sliceRepos.id, sr.id));
          deps.logger.info(
            {
              runId,
              repo: repo.fullName,
              slice: slice.seq,
              number: sr.prNumber,
              state: ended,
              next: set.headBranch,
            },
            'publish_slice: the pull request was merged or closed, publishing a separate one',
          );
          sr = { ...sr, ...set };
        }
      }
    }
    const stacksOnHead =
      prHead !== null &&
      (await git(['merge-base', '--is-ancestor', parentCommit, prHead], {
        cwd: dir,
      }).then(
        () => true,
        () => false,
      ));
    const commit = await commitTree(dir, {
      tree,
      parent: prHead ?? parentCommit,
      ...(prHead && !stacksOnHead ? { moreParents: [parentCommit] } : {}),
      message: commitMessage(data, repo, slice, count),
      author: input.author,
      committer: COMMITTER,
      date: input.date,
    });
    let sha = commit;
    if (prHead && (allMerged || (await sameContent(dir, prHead, commit))))
      sha = prHead;
    // A branch that replaced an ended PR's may not be on GitHub yet, even with the same content.
    if (!allMerged && (ended || sha !== prHead)) {
      await pushBranch(dir, url, sha, sr.headBranch, token);
      deps.logger.info(
        {
          runId,
          repo: repo.fullName,
          slice: slice.seq,
          removed: removed.length,
        },
        'pushed the slice branch',
      );
    }
    const baseRef = target ? target.sr.headBranch : repo.baseBranch;
    await deps.db
      .update(sliceRepos)
      .set({ pushedSha: sha, baseRef })
      .where(eq(sliceRepos.id, sr.id));

    // The PR: Ready when the slice passed, else a draft with its merged tasks and why.
    const draft = slice.state !== 'passed';
    const state = draft ? 'draft' : 'ready';
    const rows = srRows.map((r) =>
      r.id === sr.id ? { ...sr, pushedSha: sha, baseRef } : r,
    );
    const p: Published = {
      sliceRepo: { ...sr, pushedSha: sha, baseRef },
      repo,
      slice,
      info: infoFromRow(slice.seq, sr),
      removed,
      parentSeq: target?.slice.seq ?? null,
      separateNote,
    };
    // The run's last PR lists the skipped slices: no slice is left to build, and no other slice
    // repo waits to be published.
    const last =
      count > 1 &&
      !sliceRows.some((s) =>
        ['pending', 'running', 'testing', 'recovering'].includes(s.state),
      ) &&
      !rows.some(
        (r) =>
          r.id !== sr.id &&
          ['pending', 'retrying'].includes(r.publishState ?? ''),
      );
    const title = prTitle(
      sliceTitle(data.run.title, { seq: slice.seq, count, title: slice.title }),
    );
    const body = sliceBody(
      deps,
      data,
      sliceRows,
      rows,
      p,
      draft ? runReasonOf(data) : null,
      last ? skippedLines(sliceRows) : [],
    );
    const what = count > 1 ? ` for slice ${slice.seq}` : '';
    let pr: { number: number; url: string };
    let opened = false;
    if (sr.prNumber === null || (ended && !allMerged)) {
      pr = await deps.github.createPullRequest(token, {
        fullName: repo.fullName,
        head: sr.headBranch,
        base: baseRef,
        title,
        body,
        draft,
      });
      opened = true;
      deps.logger.info(
        {
          runId,
          repo: repo.fullName,
          slice: slice.seq,
          number: pr.number,
          draft,
        },
        'opened the slice pull request',
      );
    } else {
      pr = { number: sr.prNumber, url: sr.prUrl ?? '' };
      // GitHub can't change a merged PR between draft and ready.
      if (!allMerged) {
        await deps.github.updatePullRequest(token, {
          fullName: repo.fullName,
          number: sr.prNumber,
          title,
          body,
          draft,
          ...(sr.baseRef !== baseRef ? { base: baseRef } : {}),
        });
      }
    }
    await withTx(deps.db, async (tx) => {
      await tx
        .update(sliceRepos)
        .set({
          prNumber: pr.number,
          prUrl: pr.url,
          prState: state,
          publishState: 'published',
          publishError: null,
          publishFailingSince: null,
          publishRetries: 0,
          // Kept for the PR's later descriptions (`rewriteAllBodies`).
          removedFiles: removed,
          publishedAt: deps.clock.now(),
        })
        .where(eq(sliceRepos.id, sr.id));
      // A one-slice run is a plain run: its PR is the run repo's too (run page, `get_run_status`).
      if (count === 1)
        await tx
          .update(runRepos)
          .set({
            prNumber: pr.number,
            prUrl: pr.url,
            prState: state,
            pushedSha: sha,
            removedFiles: removed,
          })
          .where(eq(runRepos.id, repo.id));
      await appendProgress(
        tx,
        runId,
        opened
          ? `Opened ${draft ? 'a draft' : 'a'} pull request${what} on ${repo.fullName}`
          : allMerged
            ? `The pull request${what} on ${repo.fullName} was already merged with all of the work`
            : `Updated the pull request${what} on ${repo.fullName}`,
      );
    });
    return { ...pr, draft, opened, merged: allMerged };
  } finally {
    // The secret values are only needed for this repo's filter.
    secrets = [];
  }
}

/* ---------------- GitHub having trouble (run redesign R12) ---------------- */

const MIN = 60_000;

/** How long `publish_slice` keeps retrying a slice while GitHub has trouble, from its first failure. */
export const PUBLISH_RETRY_MS = 6 * 60 * MIN;

/** The wait before the `n`th retry (n from 1): 1, 2, 4, 8, 16, 30, 30 … minutes. */
export const publishRetryWaitMs = (n: number): number =>
  Math.min(30, 2 ** Math.max(0, n - 1)) * MIN;

/** The cause of a publish that gave up on GitHub, for the run's end and the ops alert. */
export const PUBLISH_GAVE_UP_CAUSE =
  'GitHub kept failing for 6 hours while opening the pull requests.';
/** The progress line of a publish's first retry (the run page then shows "GitHub is having trouble, retrying"). */
export const PUBLISH_RETRYING_PROGRESS =
  'GitHub is having trouble opening the pull requests. Retrying.';
/** The end cause of a run whose publish failed for good (not a GitHub outage). */
export const PUBLISH_FAILED_CAUSE = 'Opening a pull request failed.';

/** A slice repo whose publish gave up after 6 h of GitHub trouble: never tried again by a job. */
const gaveUp = (
  r: Pick<SliceRepoRow, 'publishState' | 'publishFailingSince'>,
) => r.publishState === 'failed' && r.publishFailingSince !== null;

/**
 * A transient GitHub error (5xx, 429, network) while publishing the slice: its repos go
 * `retrying` (first failure kept in `publish_failing_since`) and the job queues itself again after
 * `publishRetryWaitMs`. Once that wait would pass 6 h from the first failure it gives up: the
 * repos are `failed`, one `ops_alert` (`opening_prs_deadline`) is logged, and the run ends
 * through `settlePublishedRun` (`failed`, or `partial` when a PR was published, refunded).
 */
async function retryPublishLater(
  deps: Deps,
  run: Pick<typeof runs.$inferSelect, 'id'>,
  sliceSeq: number,
  ids: string[],
  error: string,
): Promise<void> {
  const now = deps.clock.now();
  const rows = await deps.db
    .select()
    .from(sliceRepos)
    .where(
      and(
        inArray(sliceRepos.id, ids),
        ne(sliceRepos.publishState, 'published'),
      ),
    );
  if (rows.length === 0) return;
  const since = new Date(
    Math.min(...rows.map((r) => (r.publishFailingSince ?? now).getTime())),
  );
  const n = Math.max(...rows.map((r) => r.publishRetries)) + 1;
  const waitMs = publishRetryWaitMs(n);
  const rowIds = rows.map((r) => r.id);
  if (now.getTime() + waitMs - since.getTime() > PUBLISH_RETRY_MS) {
    await deps.db
      .update(sliceRepos)
      .set({
        publishState: 'failed',
        publishError: error,
        publishFailingSince: since,
        publishRetries: n,
      })
      .where(inArray(sliceRepos.id, rowIds));
    opsAlert(deps.logger, {
      runId: run.id,
      step: 'opening_prs',
      check: 'opening_prs_deadline',
      kind: 'ours',
      cause: `${gitHostText(PUBLISH_GAVE_UP_CAUSE)} ${error}`,
    });
    await queueWaitingAfterFailure(deps, run.id, sliceSeq);
    return;
  }
  await withTx(deps.db, async (tx) => {
    await tx
      .update(sliceRepos)
      .set({
        publishState: 'retrying',
        publishError: error,
        publishFailingSince: since,
        publishRetries: n,
      })
      .where(inArray(sliceRepos.id, rowIds));
    // A run event, so an open run page fetches the run again and shows the retrying banner.
    if (n === 1) await appendProgress(tx, run.id, PUBLISH_RETRYING_PROGRESS);
    await deps.jobs.add(
      tx,
      'publish_slice',
      {
        runId: run.id,
        sliceSeq,
        dueAt: new Date(now.getTime() + waitMs).toISOString(),
      } satisfies PublishSlicePayload,
      {
        jobKey: `publish_slice:${run.id}:${sliceSeq}:retry${n}`,
        // Real time: the watchdog runs it sooner once `dueAt` passed on `deps.clock`
        // (`runDuePublishRetries`), so a moved dev clock brings it closer, never further.
        delayMs: waitMs,
        queueName: publishQueue(run.id),
        maxAttempts: PUBLISH_SLICE_ATTEMPTS,
      },
    );
  });
  deps.logger.warn(
    { runId: run.id, sliceSeq, retry: n, waitMs, error },
    'publish_slice: GitHub is having trouble, retrying',
  );
}

/**
 * Ends a run whose publishing gave up on GitHub (6 h): `failed` (`internal_error`) when none of
 * its PRs was published, else `partial`; both `ours`, so refunded. Used by `settlePublishedRun`
 * and the watchdog's `opening_prs` deadline.
 */
export async function endPublishGaveUp(
  tx: Tx,
  deps: Deps,
  runId: string,
  cause: string,
): Promise<{ changed: boolean; status: 'failed' | 'partial' }> {
  const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
  const published = await tx
    .select({ id: sliceRepos.id })
    .from(sliceRepos)
    .innerJoin(slices, eq(slices.id, sliceRepos.sliceId))
    .where(
      and(
        eq(slices.runId, runId),
        eq(sliceRepos.publishState, 'published'),
        isNotNull(sliceRepos.prNumber),
      ),
    );
  if (published.length === 0) {
    const { changed } = await endRun(tx, deps, runId, {
      status: 'failed',
      endReason: 'internal_error',
      detailContext: { cause },
      patch: { endKind: 'ours', endCause: cause },
    });
    return { changed, status: 'failed' };
  }
  const { changed } = await endRun(tx, deps, runId, {
    status: 'partial',
    endReason: (run?.endReason as FinishReason | null) ?? null,
    patch: { endKind: 'ours', endCause: cause },
  });
  return { changed, status: 'partial' };
}

/** Whether the slice can be published: a passed slice once its demo is in, any other at once. */
const demoIn = (slice: SliceRow): boolean =>
  slice.state !== 'passed' || slice.demo !== null;

/** The other slices with a repo still `pending` (waiting for a parent) whose demo is in. */
function waitingSeqs(
  sliceRows: SliceRow[],
  srRows: SliceRepoRow[],
  exceptSliceId: string,
): number[] {
  const waiting = srRows.filter(
    (r) =>
      r.sliceId !== exceptSliceId &&
      r.publishState === 'pending' &&
      r.bundleKey !== null &&
      demoIn(sliceRows.find((x) => x.id === r.sliceId)!),
  );
  return [
    ...new Set(
      waiting.map((r) => sliceRows.find((s) => s.id === r.sliceId)!.seq),
    ),
  ];
}

/**
 * A slice's publish is over without a PR (gave up after 6 h, or failed for good): the slices that
 * waited for it are queued, so they stack on what is published below it (or the base) instead of
 * waiting for ever.
 */
async function queueWaitingAfterFailure(
  deps: Deps,
  runId: string,
  sliceSeq: number,
): Promise<void> {
  const sliceRows = await deps.db
    .select()
    .from(slices)
    .where(eq(slices.runId, runId))
    .orderBy(asc(slices.seq));
  const slice = sliceRows.find((s) => s.seq === sliceSeq);
  if (!slice) return;
  const srRows = await deps.db
    .select()
    .from(sliceRepos)
    .where(
      inArray(
        sliceRepos.sliceId,
        sliceRows.map((s) => s.id),
      ),
    );
  const seqs = waitingSeqs(sliceRows, srRows, slice.id);
  if (seqs.length === 0) return;
  await withTx(deps.db, async (tx) => {
    for (const seq of seqs) await queuePublishSlice(tx, deps, runId, seq);
  });
}

/** The publish states that still wait to be published (by a job, or after GitHub comes back). */
const WAITING = ['pending', 'retrying', 'waiting_for_github', 'failed'];

/**
 * Publishes one slice of a run (run redesign R8, R12), the core of `publish_slice`: for each of
 * the slice's repos with a bundle that isn't published yet (`pending`, `retrying`,
 * `waiting_for_github`, `failed`), pushes its branch (one squashed commit on what it stacks on, the
 * `filterTree` rules) and opens its PR (`publishSliceRepo`): Ready for a passed slice, a draft for
 * one that didn't pass. Then every published PR's Stack section is written again, the slices
 * waiting on this one are queued and the user gets one `pr_ready` per Ready PR. A 401: the slice
 * repos wait for GitHub and the run goes on (`blockSlice`). Someone else pushed to the branch: a
 * separate PR on the next free `<branch>-<n>` (`publishSliceRepo`); the same when the user merged or
 * closed the slice's PR and there is new work. GitHub having trouble (5xx,
 * 429, network): `retrying`, rescheduled for up to 6 h (`retryPublishLater`). Any other error
 * retries (Graphile); after the last attempt the slice repos are `failed` (redacted error).
 */
export async function publishSlice(
  deps: Deps,
  runId: string,
  sliceSeq: number,
  job?: { attempts: number; maxAttempts: number },
): Promise<void> {
  const [run] = await deps.db
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);
  if (!run || run.purgedAt) return;
  const sliceRows = await deps.db
    .select()
    .from(slices)
    .where(eq(slices.runId, runId))
    .orderBy(asc(slices.seq));
  const slice = sliceRows.find((s) => s.seq === sliceSeq);
  if (!slice) return;
  // A passed slice's PRs open with its demo (R13): until it's in, they wait (`demoAttemptOver`
  // queues this job again).
  if (!demoIn(slice)) {
    deps.logger.info(
      { runId, sliceSeq },
      'publish_slice: the slice’s demo isn’t in yet, waiting',
    );
    return;
  }
  const loadRows = () =>
    deps.db
      .select()
      .from(sliceRepos)
      .where(
        inArray(
          sliceRepos.sliceId,
          sliceRows.map((s) => s.id),
        ),
      );
  const srRows = await loadRows();
  const mine = srRows.filter(
    (r) =>
      r.sliceId === slice.id &&
      r.bundleKey !== null &&
      WAITING.includes(r.publishState ?? '') &&
      !gaveUp(r),
  );
  if (mine.length === 0) return;
  const ids = mine.map((r) => r.id);

  let token: string;
  try {
    token = await getGitHubToken(deps.db, run.userId, deps.crypto);
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    await blockSlice(deps, run, ids);
    return;
  }
  const [conn] = await deps.db
    .select()
    .from(githubConnections)
    .where(eq(githubConnections.userId, run.userId))
    .limit(1);
  const author = conn
    ? {
        name: conn.githubLogin,
        email: `${conn.githubUserId}+${conn.githubLogin}@users.noreply.${new URL(gitWebUrl(deps.config)).hostname}`,
      }
    : COMMITTER;

  const workRoot = await mkdtemp(join(tmpdir(), 'gx-publish-slice-'));
  // The repo being published, for a lost access (`repoAccessLost`): the first one of the slice's otherwise.
  let current: string | null = null;
  let data: RunData | null = null;
  try {
    data = await loadRunData(deps, run);
    // A slice whose sandbox was lost for good (`failSlice`): its code is still in its checkpoint.
    for (const sr of mine) {
      const repo = data.repos.find((r) => r.id === sr.runRepoId);
      if (!repo || sr.bundleKey !== slice.checkpointRef) continue;
      sr.bundleKey = await bundleFromCheckpoint(deps, {
        workRoot,
        checkpointKey: sr.bundleKey!,
        repo,
        branch: bundleRefOf(repo, slice.seq),
        parents: ancestors(sliceRows, slice).map((a) =>
          bundleRefOf(repo, a.seq),
        ),
        key: `runs/${runId}/bundles/${repo.id}-s${slice.seq}-checkpoint.bundle`,
      });
      // Without a change there is nothing to publish, as for a slice that ended on its own.
      await deps.db
        .update(sliceRepos)
        .set({
          bundleKey: sr.bundleKey,
          finalBaseSha: repo.baseSha,
          ...(sr.bundleKey ? {} : { publishState: null }),
        })
        .where(eq(sliceRepos.id, sr.id));
    }
    const opened: { repo: string; number: number; url: string }[] = [];
    let published = 0;
    for (const sr of mine) {
      const repo = data.repos.find((r) => r.id === sr.runRepoId);
      if (!repo || !sr.bundleKey) continue;
      current = repo.fullName;
      const pr = await publishSliceRepo(deps, {
        workRoot,
        data,
        sliceRows,
        srRows: await loadRows(),
        slice,
        sr,
        repo,
        token,
        author,
        date: deps.clock.now(),
      });
      if (pr) {
        published++;
        if (!pr.draft && !pr.merged)
          opened.push({ repo: repo.fullName, number: pr.number, url: pr.url });
      } else
        await deps.db
          .update(sliceRepos)
          .set({ publishState: 'pending' })
          .where(eq(sliceRepos.id, sr.id));
    }
    current = null;
    if (published === 0) return;
    await rewriteStackSections(deps, data, token);
    // The slices that waited for this one (their parent wasn't published yet), once their own
    // demo is in.
    const seqs = waitingSeqs(sliceRows, await loadRows(), slice.id);
    await withTx(deps.db, async (tx) => {
      for (const seq of seqs) await queuePublishSlice(tx, deps, runId, seq);
      // One `pr_ready` per Ready PR (R14).
      // `sliceTitle` is the run's title on a one-slice run.
      const what = sliceTitle(run.title, {
        seq: slice.seq,
        count: sliceRows.length,
        title: slice.title,
      });
      // A cancelled run sends no notification (R9), its Ready PRs included.
      const [fresh] = await tx
        .select({ cancelRequestedAt: runs.cancelRequestedAt })
        .from(runs)
        .where(eq(runs.id, runId));
      for (const pr of fresh?.cancelRequestedAt ? [] : opened)
        await notify(tx, deps, {
          userId: run.userId,
          kind: 'pr_ready',
          dedupeKey: `pr_ready:${runId}:${slice.seq}:${pr.repo}`,
          text: `${what}: the pull request on ${pr.repo} is ready for review.`,
          href: `/runs/${toApiId('run', runId)}`,
          runId,
        });
    });
    deps.logger.info(
      { runId, sliceSeq, prs: published, queued: seqs },
      'published the slice',
    );
  } catch (err) {
    // A 401 first: the publish waits for GitHub, it isn't retried.
    if (isRevoked(err)) {
      await blockSlice(deps, run, ids);
      return;
    }
    // The repo is gone (404) or can't be pushed to (403): the publish waits for the access (R4.5).
    if (repoAccessLost(err)) {
      const repo =
        current ??
        data?.repos.find((r) => mine.some((m) => m.runRepoId === r.id))
          ?.fullName ??
        'the repo';
      await blockSlice(deps, run, ids, { repo });
      return;
    }
    const redacted = async () => {
      const repoIds = new Set(mine.map((r) => r.runRepoId));
      const secrets: string[] = [];
      for (const r of (await loadRunData(deps, run)).repos)
        if (repoIds.has(r.id) && r.repoId)
          secrets.push(
            ...Object.values(
              await getRepoSecrets(deps.db, r.repoId, deps.crypto),
            ),
          );
      return redact(err instanceof Error ? err.message : String(err), secrets);
    };
    // GitHub is having trouble (5xx, 429, network): the job reschedules itself.
    if (isGitHubTransient(err)) {
      await retryPublishLater(deps, run, sliceSeq, ids, await redacted());
      return;
    }
    if (job && job.attempts >= job.maxAttempts) {
      const message = await redacted();
      await markSliceRepos(deps, ids, 'failed', message);
      deps.logger.error(
        { runId, sliceSeq, error: message },
        'publish_slice failed for good',
      );
      // `publishSliceJob` settles the run next (`failed`, or `partial` with a PR; refunded).
      await queueWaitingAfterFailure(deps, runId, sliceSeq);
      return;
    }
    throw err;
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
}

/**
 * `publish_slice { runId, sliceSeq }` (run redesign R8), in the run's publish queue: publishes the
 * slice (`publishSlice`), then ends the run when that was the last thing to do
 * (`settlePublishedRun`).
 */
export const publishSliceJob: JobHandler<PublishSlicePayload> = async (
  { runId, sliceSeq },
  deps,
  job,
) => {
  await publishSlice(deps, runId, sliceSeq, job);
  // The run's last job: every PR's description again with the final data, then the end.
  const ends = await withTx(deps.db, (tx) => publishingOver(tx, deps, runId));
  if (ends) await rewriteAllBodies(deps, runId);
  await withTx(deps.db, (tx) =>
    settlePublishedRun(tx, deps, runId, { rewritten: ends }),
  );
};

/**
 * Every published PR's description written again before the run ends: verdicts a slice sent
 * after its PR opened (`slice_finished`), the whole Stack, and on the run's last PR the skipped
 * slices. (The demo is in the first description already: the PR opens after it.) Best effort: an error is logged, the run
 * ends anyway.
 */
async function rewriteAllBodies(deps: Deps, runId: string): Promise<void> {
  const [run] = await deps.db
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);
  if (!run) return;
  const sliceRows = await deps.db
    .select()
    .from(slices)
    .where(eq(slices.runId, runId))
    .orderBy(asc(slices.seq));
  if (sliceRows.length === 0) return;
  const srRows = await deps.db
    .select()
    .from(sliceRepos)
    .where(
      inArray(
        sliceRepos.sliceId,
        sliceRows.map((s) => s.id),
      ),
    );
  const prs = srRows.filter(
    (r) => r.prNumber !== null && r.publishState === 'published',
  );
  if (prs.length === 0) return;
  let token: string;
  try {
    token = await getGitHubToken(deps.db, run.userId, deps.crypto);
  } catch {
    return;
  }
  const data = await loadRunData(deps, run);
  // The run's last PR is the last one published.
  const lastId = [...prs]
    .sort(
      (a, b) =>
        (a.publishedAt?.getTime() ?? 0) - (b.publishedAt?.getTime() ?? 0),
    )
    .at(-1)!.id;
  for (const sr of prs) {
    const repo = data.repos.find((r) => r.id === sr.runRepoId);
    const slice = sliceRows.find((x) => x.id === sr.sliceId);
    if (!repo || !slice) continue;
    const p: Published = {
      sliceRepo: sr,
      repo,
      slice,
      info: infoFromRow(slice.seq, sr),
      removed: (sr.removedFiles as RemovedFile[] | null) ?? [],
      parentSeq: parentSeqOf(sliceRows, srRows, sr),
    };
    const draft = slice.state !== 'passed';
    try {
      // A separate PR keeps its note.
      if (sr.replacedBranch !== null)
        p.separateNote = separateNoteOf(
          (await deps.github.getPullRequestBody(token, {
            fullName: repo.fullName,
            number: sr.prNumber!,
          })) ?? '',
        );
      await deps.github.updatePullRequest(token, {
        fullName: repo.fullName,
        number: sr.prNumber!,
        body: sliceBody(
          deps,
          data,
          sliceRows,
          srRows,
          p,
          draft ? runReasonOf(data) : null,
          sr.id === lastId && sliceRows.length > 1
            ? skippedLines(sliceRows)
            : [],
        ),
      });
    } catch (err) {
      deps.logger.warn(
        { runId, repo: repo.fullName, slice: slice.seq, err: String(err) },
        'could not write the pull request’s description again at the end',
      );
    }
  }
}

/** "Slice 7", "Slice 7 and slice 8", "Slice 1, slice 2 and slice 3". */
function sliceList(seqs: number[]): string {
  const names = seqs.map((s, i) => `${i === 0 ? 'Slice' : 'slice'} ${s}`);
  return names.length <= 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** A partly done run's notification (run-retry PRD §7.8); a one-slice run's has no slice wording. */
export function partialText(
  title: string,
  prCount: number,
  end: { failed: number[]; anyPassed: boolean; sliceCount: number },
): string {
  if (prCount === 0)
    return end.anyPassed || end.sliceCount <= 1
      ? `${title} ended partly done.`
      : `${title} ended partly done. No slice finished.`;
  const head = `${title} ended partly done: ${prCount} ${plural(prCount, 'pull request', 'pull requests')}.`;
  if (end.failed.length === 0 || end.sliceCount <= 1) return head;
  return `${head} ${sliceList(end.failed)} didn't finish.`;
}

/**
 * Ends a run whose publishing is over (run redesign R8): called after each `publish_slice` and
 * after each slice's build ends (`slice_finished`, `finished`). Nothing happens while a slice is
 * pending, running or testing, or before the build's end moved the run to `opening_prs` (the run
 * stays `running` while other slices build). From `opening_prs`, once no `publish_slice` job of
 * the run waits in `publishQueue(runId)` and no slice repo is `pending` or `retrying`
 * (`publishingOver`):
 * - a slice repo waiting for GitHub holds the run (`waiting_for_github`, `holdRunForGitHub`);
 * - PRs not written again yet (`rewritten`): a last `publish_slice` is queued, which writes every
 *   description with the final data (`rewriteAllBodies`) and then ends the run;
 * - a cancel ends it `cancelled` (`user_cancelled`, or `ai_unavailable` when the AI provider
 *   stopped it: `cancelEndReason`), with no notification;
 * - every slice passed and every PR is published: `done` (`pr_ready` already went per PR; a run
 *   that changed nothing gets one saying so);
 * - else `partial`, with `run_partial`.
 */
/**
 * Whether the run's publishing is over: `opening_prs`, no slice left to build, no slice repo
 * `pending` or `retrying` and no `publish_slice` job waiting in `publishQueue(runId)` (a running
 * one settles the run itself at its end).
 */
async function publishingOver(
  tx: Tx,
  deps: Deps,
  runId: string,
): Promise<boolean> {
  const [run] = await tx
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!run || run.status !== 'opening_prs') return false;
  if (await slicesLeft(tx, runId)) return false;
  const rows = await tx
    .select({ publishState: sliceRepos.publishState })
    .from(sliceRepos)
    .innerJoin(slices, eq(slices.id, sliceRepos.sliceId))
    .where(eq(slices.runId, runId));
  if (
    rows.some(
      (r) => r.publishState === 'pending' || r.publishState === 'retrying',
    )
  )
    return false;
  const { rows: jobs } = await deps.pool.query<{ n: string }>(
    `select count(*) as n from graphile_worker.jobs
     where task_identifier = 'publish_slice' and queue_name = $1
       and attempts < max_attempts and locked_at is null`,
    [publishQueue(runId)],
  );
  return Number(jobs[0]?.n ?? 0) === 0;
}

export async function settlePublishedRun(
  tx: Tx,
  deps: Deps,
  runId: string,
  opts: { rewritten?: boolean } = {},
): Promise<void> {
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for('update');
  if (!run || run.status !== 'opening_prs') return;
  if (!(await publishingOver(tx, deps, runId))) return;
  const sliceRows = await tx
    .select()
    .from(slices)
    .where(eq(slices.runId, runId));
  const srRows = sliceRows.length
    ? await tx
        .select()
        .from(sliceRepos)
        .where(
          inArray(
            sliceRepos.sliceId,
            sliceRows.map((s) => s.id),
          ),
        )
    : [];
  if (srRows.some((r) => r.publishState === 'waiting_for_github')) {
    await holdRunForGitHub(tx, deps, run);
    return;
  }
  // PRs to write again with the final data first: the run's last `publish_slice` does it.
  if (
    !opts.rewritten &&
    srRows.some((r) => r.prNumber !== null && r.publishState === 'published')
  ) {
    const last = Math.max(...sliceRows.map((s) => s.seq));
    await queuePublishSlice(
      tx,
      deps,
      runId,
      last,
      `publish_slice:${runId}:final`,
    );
    return;
  }

  const prCount = srRows.filter(
    (r) => r.prNumber !== null && r.publishState === 'published',
  ).length;
  // A publish gave up on GitHub (6 h), or failed for good: ours, refunded.
  if (srRows.some((r) => r.bundleKey !== null && r.publishState === 'failed')) {
    const cause = srRows.some(gaveUp)
      ? gitHostText(PUBLISH_GAVE_UP_CAUSE)
      : PUBLISH_FAILED_CAUSE;
    const { changed, status } = await endPublishGaveUp(tx, deps, runId, cause);
    deps.logger.info(
      { runId, status, prs: prCount },
      'the run’s publishing gave up on GitHub',
    );
    if (!changed || status === 'failed' || run.cancelRequestedAt !== null)
      return;
    await notify(tx, deps, {
      userId: run.userId,
      kind: 'run_partial',
      dedupeKey: `run_partial:${runId}`,
      text: partialText(run.title, prCount, {
        failed: sliceRows
          .filter((s) => s.state === 'failed')
          .map((s) => s.seq)
          .sort((a, b) => a - b),
        anyPassed: sliceRows.some((s) => s.state === 'passed'),
        sliceCount: sliceRows.length,
      }),
      href: `/runs/${toApiId('run', runId)}`,
      runId,
    });
    return;
  }
  const allPassed =
    sliceRows.length > 0 && sliceRows.every((s) => s.state === 'passed');
  const allPublished = srRows
    .filter((r) => r.bundleKey !== null)
    .every((r) => r.publishState === 'published');
  const cancelled = run.cancelRequestedAt !== null;
  const status = cancelled
    ? 'cancelled'
    : allPassed && allPublished
      ? 'done'
      : 'partial';
  const { changed } = await endRun(tx, deps, runId, {
    status,
    // A cancel ends with the reason it was requested with (the user's, or `ai_unavailable`).
    endReason: cancelled
      ? await cancelEndReason(tx, runId)
      : status === 'done'
        ? null
        : ((run.endReason as FinishReason | null) ?? null),
  });
  deps.logger.info(
    { runId, status, prs: prCount },
    'the run’s publishing is over',
  );
  // A cancel with work ends `cancelled` after publishing, with no notification (R2, R9).
  if (!changed || cancelled) return;
  const href = `/runs/${toApiId('run', runId)}`;
  if (status === 'done') {
    if (prCount === 0)
      await notify(tx, deps, {
        userId: run.userId,
        kind: 'pr_ready',
        dedupeKey: `pr_ready:${runId}`,
        text: `${run.title}: done. No changes were needed.`,
        href,
        runId,
      });
    return;
  }
  await notify(tx, deps, {
    userId: run.userId,
    kind: 'run_partial',
    dedupeKey: `run_partial:${runId}`,
    text: partialText(run.title, prCount, {
      failed: sliceRows
        .filter((s) => s.state === 'failed')
        .map((s) => s.seq)
        .sort((a, b) => a - b),
      anyPassed: sliceRows.some((s) => s.state === 'passed'),
      sliceCount: sliceRows.length,
    }),
    href,
    runId,
  });
}
