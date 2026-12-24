import {
  DEMO_REASON_TEXT,
  JOINT_REPO,
  modelLabel,
  PROVIDER_LABELS,
  testPlanResult,
  testPlanSummary,
  type BaselineFailure,
  type DemoApiExample,
  type DemoCliExample,
  type DemoView,
  type Provider,
  type ReviewerResult,
  type TestPlanCaseResult,
} from '@graph-execution-cloud/contracts';
import { CONTACT_EMAIL } from '@graph-execution-cloud/shared';
import type { RemovedFile, RemovedReason } from './filter.js';

const MAX_REVIEW_FINDINGS = 10;

/** GitHub refuses a pull request (422) whose title or description is longer than this, in characters. */
const PR_TITLE_LIMIT = 256;
export const PR_BODY_LIMIT = 65_536;
/** Our own limit for a description: room is left for the Stack section to grow (`withStackSection`). */
const MAX_BODY = 60_000;
/** Files listed one by one under "Removed from the changes"; the rest is only counted. */
const MAX_REMOVED_FILES = 50;

/** The `## Reviews` section: one group per reviewer, in stored order, separated by blank lines. */
function reviewsSection(reviews: ReviewerResult[]): string[] {
  const out = ['## Reviews'];
  for (const r of reviews) {
    out.push('');
    if (r.status === 'not_needed') {
      out.push(`**${r.name}**: not needed (no matching files).`);
    } else if (r.status === 'not_performed') {
      out.push(`**${r.name}**: not performed.`);
    } else if (r.findings.length === 0) {
      out.push(`**${r.name}**: no open findings.`);
    } else {
      const advice = r.block === 'advice';
      const n = r.findings.length;
      const noun = advice ? 'note' : 'finding';
      out.push(
        `**${r.name}**${advice ? ' (advice only)' : ''}: ${n} ${noun}${n === 1 ? '' : 's'}`,
      );
      for (const f of r.findings.slice(0, MAX_REVIEW_FINDINGS)) {
        const where = f.file ? `${f.file}${f.line !== undefined ? `:${f.line}` : ''}: ` : '';
        out.push(`- [${f.severity}] ${where}${f.description.replace(/\s*\n\s*/g, ' ').trim()}`);
      }
      if (n > MAX_REVIEW_FINDINGS)
        out.push(`- …and ${n - MAX_REVIEW_FINDINGS} more (see the run page)`);
    }
  }
  return out;
}

/** The PR description (PRD 6.7): Markdown, sections in a fixed order. */

export interface PrTask {
  seq: number;
  title: string;
  state: string;
  summary: string | null;
}

export interface PrDecision {
  decidedBy: 'arbiter' | 'user';
  action: string;
  summary: string;
  /** What was decided about: the escalation's reason or the question's prompt. */
  about: string | null;
  /** The escalated task's number. */
  taskSeq: number | null;
  /** True when the decision resolved an escalation. */
  escalation: boolean;
}

export interface PrUnanswered {
  prompt: string;
  droppedSeqs: number[];
}

export interface PrDescriptionData {
  title: string;
  prd: string;
  outcome: 'done' | 'partial';
  reason: string | null;
  /** This repo's full name. */
  repo: string;
  /** This repo's tasks, in order. */
  tasks: PrTask[];
  /** Every task of the run that isn't done, for the draft note. */
  missing: PrTask[];
  decisions: PrDecision[];
  unanswered: PrUnanswered[];
  /** The tests that already failed before the run, with the secret that would enable each one when known. */
  baselineFailures: BaselineFailure[];
  removed: RemovedFile[];
  setupFileAdded: boolean;
  /** The run's demo (PRD run-demo), the same in every PR of the run. Null or absent: no Demo section. */
  demo?: PrDemo | null;
  /** Whether this run added `.gx/demo.md` to the repo or changed it. Null or absent: neither. */
  demoFile?: 'added' | 'updated' | null;
  /** The engine run's reviewer results for this PR (`review_results`). Null or absent: no Reviews section. */
  reviews?: ReviewerResult[] | null;
  related: { repo: string; url: string | null; number: number | null }[];
  /** Repos of the run that needed no changes (no PR). */
  noChanges: string[];
  runUrl: string;
  /** The test plan's final verdicts on this repo's cases and the joint ones (PRD §7.4). Empty or absent: no Test plan section. */
  testPlan?: TestPlanCaseResult[] | null;
  /** Why repos of the run aren't done although their tasks are (a failing `must` case), as `repo: reason`. */
  notDoneReasons?: string[];
  /**
   * The slice this PR is for, on a sliced run (stacked-slices PRD §7.7): a Stack section at the
   * top, the slice's summary in place of the PRD's, and `tasks`, `missing`, `decisions`,
   * `unanswered` and `testPlan` given for the slice only. `demo` is the slice's own (`slices.demo`,
   * only on a passed slice). Null or absent: an unsliced run's PR.
   */
  slice?: PrSlice | null;
  /**
   * The run's last PR (run redesign R8): one line per skipped slice, "Skipped: slice <n>
   * (<title>), because slice <parent> failed.". Empty or absent: none.
   */
  skipped?: string[];
  /** Why this is a separate PR (`separatePrNote`, `endedPrNote`): the description starts with it. */
  separateNote?: string | null;
  /** The run's agent, as a line of the Summary section. Absent: no line. */
  agent?: PrAgent | null;
}

/** One slice in a PR's Stack section. */
export interface PrStackEntry {
  seq: number;
  title: string;
  /** How deep it is in the forest: 0 for a root. */
  depth: number;
  state: string;
  /** Its PR in this PR's repo, or null; `draft` when the PR is a draft (`slice_repos.pr_state`). */
  pr: { number: number; url: string; draft?: boolean } | null;
  /** Its PRs in the run's other repos. */
  otherPrs: { repo: string; number: number; url: string; draft?: boolean }[];
}

export interface PrSlice {
  seq: number;
  /** How many slices the run has. */
  count: number;
  title: string;
  summary: string;
  /** The run's slices, parents before their children (depth first, in `seq` order). */
  stack: PrStackEntry[];
  /** The repo's base branch. */
  baseBranch: string;
  /** This PR's branch (`gx/<run-id>-s<seq>`). */
  headBranch: string;
  /** The parent slice's PR, when this PR's base is the parent slice's branch. */
  parent: { number: number; branch: string } | null;
}

/** The run's coding agent and the models snapshotted on the run. */
export interface PrAgent {
  provider: Provider;
  strongModel: string;
  lightModel: string;
}

/** `Agent: Claude · Opus 5.5 (planning and decisions) · Sonnet 5.5 (tasks)`. */
export function agentLine(a: PrAgent): string {
  return `Agent: ${PROVIDER_LABELS[a.provider]} · ${modelLabel(a.provider, a.strongModel)} (planning and decisions) · ${modelLabel(a.provider, a.lightModel)} (tasks)`;
}

export interface PrDemo {
  view: DemoView;
  /** The GIF's public URL, or null when there's no GIF (dropped, or no UI flow). */
  gifUrl: string | null;
  /** One entry per recorded video, with its GIF and public mp4 URLs. Empty or absent: the single-GIF form. */
  videos?: { title: string; gifUrl: string | null; mp4Url: string }[];
}

const STATUS: Record<string, string> = {
  merged: 'Done',
  dropped: 'Dropped',
};
const statusOf = (state: string) => STATUS[state] ?? 'Not done';

const REMOVED_WHY: Record<RemovedReason, string> = {
  dependencies: 'installed dependencies',
  build_output: 'build output',
  env_file: 'an environment file',
  too_large: 'over 5 MB',
  secret_value: 'contains a test secret value',
};

const REASON_TEXT: Record<string, string> = {
  compute_limit: "today's working hours ran out",
  question_expired: 'a question wasn’t answered in time',
  user_cancelled: 'the run was cancelled',
  ai_unavailable: 'the AI provider was unavailable, so the run stopped',
  out_of_hours: `You ran out of working hours, so the run saved its work and stopped. Finished work is in the pull requests. Need more hours? Email ${CONTACT_EMAIL}. You can resume the run within 30 days`,
};

/** A draft because the run stopped early: the user cancelled it, or the AI provider stopped it. */
const stoppedEarly = (reason: string | null | undefined) =>
  reason === 'user_cancelled' ||
  reason === 'ai_unavailable' ||
  reason === 'out_of_hours';

/** The PRD's first paragraph: the first block of text that isn't a heading or a comment. */
export function firstParagraph(prd: string): string {
  const text = prd.replace(/<!--[\s\S]*?-->/g, '');
  for (const block of text.split(/\n\s*\n/)) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    if (lines.length > 0) return lines.join(' ');
  }
  return '';
}

const decider = (d: PrDecision) =>
  d.decidedBy === 'arbiter' ? 'Decided by the arbiter' : 'Decided by you';
const list = (seqs: number[]) => seqs.map((s) => `#${s}`).join(', ');

/** A slice PR's title (stacked-slices PRD §7.7): `<run title> (<seq>/<count>): <slice title>`. */
export const sliceTitle = (
  runTitle: string,
  slice: Pick<PrSlice, 'seq' | 'count' | 'title'>,
) =>
  // A one-slice run is a plain run: its PR is titled with the run.
  slice.count === 1
    ? runTitle
    : `${runTitle} (${slice.seq}/${slice.count}): ${slice.title}`;

/** The title as GitHub takes it (`PR_TITLE_LIMIT`): the end of a longer one is cut. */
export const prTitle = (title: string): string =>
  title.length <= PR_TITLE_LIMIT
    ? title
    : `${cutText(title, PR_TITLE_LIMIT - 1).trimEnd()}…`;

/** The text's first `max` characters, never half of a surrogate pair. */
const cutText = (text: string, max: number): string =>
  text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');

const SLICE_STATE: Record<string, string> = {
  passed: 'passed',
  failed: 'failed',
  skipped: 'skipped, no PR',
};

/** A PR link's state in the Stack: the PR's own (ready or draft), not its slice's. */
const draftMark = (pr: { draft?: boolean }) => (pr.draft ? ' (draft)' : '');

/** The `## Stack` section of a slice PR: the forest with each PR, then how to merge this one. */
export function stackSection(slice: PrSlice): string[] {
  const out = ['## Stack', ''];
  for (const e of slice.stack) {
    const prs = [
      ...(e.pr ? [`[#${e.pr.number}](${e.pr.url})${draftMark(e.pr)}`] : []),
      ...e.otherPrs.map(
        (p) => `[${p.repo}#${p.number}](${p.url})${draftMark(p)}`,
      ),
    ];
    const where =
      prs.length > 0 ? prs.join(', ') : e.state === 'skipped' ? null : 'no PR';
    const state = SLICE_STATE[e.state] ?? e.state;
    const here = e.seq === slice.seq ? ' **(this PR)**' : '';
    out.push(
      `${'  '.repeat(e.depth)}- ${e.seq}. ${e.title}: ${where ? `${where}, ` : ''}${state}${here}`,
    );
  }
  if (slice.parent) {
    const p = `#${slice.parent.number}`;
    const base = slice.baseBranch;
    out.push(
      '',
      `Merge this after ${p}. Once ${p} is merged, change this PR's base to \`${base}\` (GitHub does this for you if ${p}'s branch is deleted on merge). If ${p} was squash-merged, rebase this branch onto \`${base}\` first: \`git rebase --onto origin/${base} origin/${slice.parent.branch} ${slice.headBranch}\`.`,
    );
  } else if (slice.stack.length > 1) {
    out.push(
      '',
      'Merge the stack bottom-up: a PR listed under another one goes in after it.',
    );
  }
  return out;
}

/** The first line of a PR opened on a new branch because someone else pushed to `branch`. */
export const separatePrNote = (branch: string) =>
  `The branch \`${branch}\` was changed by someone else, so this is a separate pull request.`;

/** The first line of a PR opened because the slice's PR `number` was merged or closed before its work was done. */
export const endedPrNote = (number: number, state: 'merged' | 'closed') =>
  `Pull request #${number} was already ${state}, so this is a separate pull request.`;

/** The `separatePrNote` or `endedPrNote` a description starts with, or null. */
export const separateNoteOf = (body: string): string | null =>
  /^(?:The branch `[^`\n]*` was changed by someone else|Pull request #\d+ was already (?:merged|closed)), so this is a separate pull request\.(?=\n\n)/.exec(
    body,
  )?.[0] ?? null;

export function buildPrDescription(d: PrDescriptionData): string {
  const out: string[] = [];
  if (d.separateNote) out.push(d.separateNote, '');
  if (d.slice) out.push(...stackSection(d.slice), '');

  if (d.outcome === 'partial' && stoppedEarly(d.reason)) {
    out.push(`> **This is a draft: ${REASON_TEXT[d.reason!]}.**`);
    if (d.missing.length > 0) {
      out.push('>', '> Not done:');
      for (const t of d.missing)
        out.push(
          `> - #${t.seq} ${t.title} (${statusOf(t.state).toLowerCase()})`,
        );
    }
    out.push('');
  } else if (d.outcome === 'partial') {
    const failures = d.notDoneReasons ?? [];
    const why = d.reason
      ? (REASON_TEXT[d.reason] ?? d.reason)
      : failures.length > 0 && d.missing.length === 0
        ? 'a test case still fails'
        : 'some tasks didn’t finish';
    const missing =
      d.missing.length > 0
        ? ` Missing: ${d.missing.map((t) => `#${t.seq} ${t.title} (${statusOf(t.state).toLowerCase()})`).join(', ')}.`
        : '';
    out.push(
      `> **This is a draft: the run ended partly done.** It stopped because ${why}.${missing}`,
    );
    if (failures.length > 0) {
      out.push('>', '> Not done:');
      for (const f of failures) out.push(`> - ${f}`);
    }
    out.push('');
  }

  const summary = d.slice ? d.slice.summary.trim() : firstParagraph(d.prd);
  out.push(
    '## Summary',
    '',
    `**${d.slice ? sliceTitle(d.title, d.slice) : d.title}**`,
    '',
  );
  if (summary) out.push(summary, '');
  if (d.agent) out.push(agentLine(d.agent), '');

  out.push('## Tasks', '');
  if (d.tasks.length === 0) out.push('No tasks in this repo.');
  for (const t of d.tasks)
    out.push(`- #${t.seq} ${t.title}: ${statusOf(t.state)}`);
  out.push('');
  if (d.skipped && d.skipped.length > 0) out.push(...d.skipped, '');

  out.push('## Decisions', '');
  const escalations = d.decisions.filter((x) => x.escalation);
  const assumptions = d.decisions.filter(
    (x) => !x.escalation && x.action === 'assumption',
  );
  const others = d.decisions.filter(
    (x) => !x.escalation && x.action !== 'assumption',
  );
  if (
    escalations.length +
      assumptions.length +
      others.length +
      d.unanswered.length ===
    0
  ) {
    out.push('No escalations, assumptions or unanswered questions.');
  }
  for (const x of escalations) {
    const task = x.taskSeq !== null ? `#${x.taskSeq}: ` : '';
    const about = x.about ? `${x.about} → ` : '';
    out.push(`- ${task}${about}${x.summary} ${decider(x)}.`);
  }
  for (const x of others) {
    const about = x.about ? `${x.about} → ` : '';
    out.push(`- ${about}${x.summary} ${decider(x)}.`);
  }
  for (const x of assumptions) {
    const about = x.about ? ` (${x.about})` : '';
    out.push(`- Assumption by the arbiter${about}: ${x.summary}`);
  }
  for (const q of d.unanswered) {
    const dropped =
      q.droppedSeqs.length > 0 ? ` Dropped ${list(q.droppedSeqs)}.` : '';
    out.push(`- Unanswered: ${q.prompt}${dropped}`);
  }
  out.push('');

  out.push('## Review and test notes', '');
  const notes = d.tasks.filter((t) => t.summary);
  if (notes.length === 0 && !d.setupFileAdded && !d.demoFile)
    out.push('No notes.');
  for (const t of notes) out.push(`- #${t.seq} ${t.title}: ${t.summary}`);
  if (d.setupFileAdded)
    out.push(
      '- Adds `.gx/setup.json`, the setup gx worked out for this repo, so later runs can use it.',
    );
  if (d.demoFile) {
    const verb = d.demoFile === 'added' ? 'Adds' : 'Updates';
    out.push(
      `- ${verb} .gx/demo.md, how gx starts this app for the demo, so later runs can reuse it.`,
    );
  }
  out.push('');

  if (d.reviews) out.push(...reviewsSection(d.reviews), '');

  if (d.testPlan && d.testPlan.length > 0)
    out.push(...testPlanSection(d.testPlan, d.slice?.seq), '');

  // A slice PR shows its slice's own demo here (`slices.demo`).
  if (d.demo) out.push(...demoSection(d.demo, d.runUrl), '');

  out.push('## Checks', '');
  out.push(...checksSection(d.baselineFailures), '');

  if (d.removed.length > 0) {
    out.push(
      '## Removed from the changes',
      '',
      'These files were left out of this PR:',
      '',
    );
    out.push(...removedLines(d.removed), '');
  }

  const related = d.related.filter((r) => r.repo !== d.repo);
  if (related.length > 0 || d.noChanges.length > 0) {
    out.push('## Related pull requests', '');
    for (const r of related)
      out.push(
        `- ${r.repo}: ${r.url ? `[#${r.number}](${r.url})` : 'not opened yet'}`,
      );
    const cancelled = d.outcome === 'partial' && stoppedEarly(d.reason);
    for (const repo of d.noChanges)
      out.push(
        cancelled
          ? `- No finished work in ${repo}`
          : `- No changes were needed in ${repo}`,
      );
    out.push('');
  }

  return fitBody(out.join('\n'), `Run page: ${d.runUrl}\n`);
}

/**
 * One line per removed file, up to `MAX_REMOVED_FILES`. When there are more, dependencies and build
 * output go last, so a file someone wrote is the last to be left out, and the rest is counted.
 */
function removedLines(removed: RemovedFile[]): string[] {
  const line = (r: RemovedFile) => `- \`${r.path}\`: ${REMOVED_WHY[r.reason]}`;
  if (removed.length <= MAX_REMOVED_FILES) return removed.map(line);
  const generated = (r: RemovedFile) =>
    r.reason === 'dependencies' || r.reason === 'build_output';
  const sorted = [...removed.filter((r) => !generated(r)), ...removed.filter(generated)];
  const rest = sorted.slice(MAX_REMOVED_FILES);
  const why = [...new Set(rest.map((r) => REMOVED_WHY[r.reason]))].join(', ');
  return [
    ...sorted.slice(0, MAX_REMOVED_FILES).map(line),
    `- …and ${rest.length} more ${rest.length === 1 ? 'file' : 'files'} (${why})`,
  ];
}

/** The description with its last line, cut to `MAX_BODY` at a line's end when it is longer. */
function fitBody(body: string, lastLine: string): string {
  const whole = `${body}\n${lastLine}`;
  if (whole.length <= MAX_BODY) return whole;
  const head = cutText(body, MAX_BODY - 1_000);
  const lines = head.slice(0, head.lastIndexOf('\n')).split('\n');
  // A code block cut in the middle is closed, or the rest would be part of it.
  let fence: string | null = null;
  for (const l of lines) {
    const ticks = /^`{3,}/.exec(l)?.[0];
    if (!ticks) continue;
    if (fence === null) fence = ticks;
    else if (l === fence) fence = null;
  }
  if (fence !== null) lines.push(fence);
  return `${lines.join('\n')}\n\n_This description was too long for GitHub, so the end is left out._\n\n${lastLine}`;
}

const RESULT: Record<TestPlanCaseResult['verdict'], string> = {
  pass: 'Pass',
  fail: 'Fail',
  blocked: 'Blocked',
  waived: 'Waived',
};

/** Text for one Markdown table cell: one line, pipes escaped. */
const cell = (text: string) =>
  text.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();

/** The 'Test plan' section (PRD §7.4): the summary line, then a table of ID, title and result. */
export function testPlanSection(
  cases: TestPlanCaseResult[],
  /** On a slice PR: the slice's seq; an ancestor's case it re-ran is marked `(from slice <n>)`. */
  ownSlice?: number,
): string[] {
  const out = [
    '## Test plan',
    '',
    `${testPlanSummary(testPlanResult(cases))}.`,
    '',
    '| ID | Title | Result |',
    '| --- | --- | --- |',
  ];
  for (const c of cases) {
    const from =
      ownSlice !== undefined && c.slice !== undefined && c.slice !== ownSlice
        ? ` (from slice ${c.slice})`
        : '';
    const title = `${c.repo === JOINT_REPO ? `${c.title} (joint)` : c.title}${from}`;
    // A waived case is never shown as passed: `Waived — <why it was accepted>`.
    const result =
      c.verdict !== 'pass' && c.note
        ? `${RESULT[c.verdict]}${c.verdict === 'waived' ? ' —' : ':'} ${c.note}`
        : RESULT[c.verdict];
    out.push(
      `| ${cell(c.id)} | ${cell(title)} | ${cell(result)} |`,
    );
  }
  return out;
}

/** Bodies and outputs longer than this are cut (PRD run-demo, "Server"). */
export const DEMO_MAX_LINES = 60;

/** Header values never shown, even if the runner's scrub missed them. */
const HIDDEN_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
]);

/** The text, cut to its first `DEMO_MAX_LINES` lines followed by `… (cut)` when longer. */
export function cutLines(text: string): string {
  const lines = text.replace(/\n$/, '').split('\n');
  if (lines.length <= DEMO_MAX_LINES) return lines.join('\n');
  return [...lines.slice(0, DEMO_MAX_LINES), '… (cut)'].join('\n');
}

/** A fenced block whose fence is longer than any run of backticks in the content. */
export function fenced(lang: string, content: string): string {
  const longest = Math.max(
    0,
    ...(content.match(/`+/g) ?? []).map((r) => r.length),
  );
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${content}\n${fence}`;
}

function headerLines(headers: Record<string, string>): string[] {
  return Object.entries(headers).map(
    ([k, v]) => `${k}: ${HIDDEN_HEADERS.has(k.toLowerCase()) ? '***' : v}`,
  );
}

/** Headers, then a blank line and the body when there is one. */
function message(
  first: string,
  headers: Record<string, string>,
  body: string | null,
): string[] {
  const lines = [first, ...headerLines(headers)];
  if (body !== null && body !== '') lines.push('', cutLines(body));
  return lines;
}

function apiBlock(x: DemoApiExample): string {
  const request = message(
    `${x.request.method.toUpperCase()} ${x.request.url}`,
    x.request.headers,
    x.request.body,
  );
  const response = message(
    `HTTP/1.1 ${x.response.status}`,
    x.response.headers,
    x.response.body,
  );
  return fenced('http', [...request, '', ...response].join('\n'));
}

function cliBlock(x: DemoCliExample): string {
  const output = cutLines(x.output);
  return fenced(
    'console',
    output ? `$ ${x.command}\n${output}` : `$ ${x.command}`,
  );
}

/**
 * Why a demo wasn't recorded, in words, without a final period: the demo's own detail when it has
 * one ("fake demo failure", "The demo took longer than 40 minutes"), else its reason's text.
 * The PR's "No demo: …" line and the `demo_skipped` notification both use it.
 */
export function demoSkipReason(v: Pick<DemoView, 'reason' | 'detail'>): string {
  const text = v.detail?.trim() || (v.reason ? DEMO_REASON_TEXT[v.reason] : 'it wasn’t recorded');
  return text.replace(/\.+$/, '');
}

/** The `## Demo` section (PRD run-demo, "Server" → PR description). */
function demoSection(demo: PrDemo, runUrl: string): string[] {
  const v = demo.view;
  const out: string[] = ['## Demo', ''];
  if (v.status !== 'recorded') {
    out.push(`No demo: ${demoSkipReason(v)}.`);
  } else {
    const listed = demo.videos ?? [];
    // A demo recorded before each video got its own GIF has only the run's single GIF: show
    // that one as before, not one GIF-less block per video.
    const videos =
      listed.some((x) => x.gifUrl) || !demo.gifUrl ? listed : [];
    if (videos.length > 0) {
      for (const [i, vid] of videos.entries()) {
        if (i > 0) out.push('');
        out.push(`**${vid.title}**`, '');
        if (vid.gifUrl)
          out.push(`[![${vid.title}](${vid.gifUrl})](${vid.mp4Url})`, '');
        out.push(`[Watch the full video](${vid.mp4Url})`);
      }
      out.push('');
    } else if (demo.gifUrl)
      out.push(`[![Demo](${demo.gifUrl})](${runUrl}#demo)`, '');
    if (v.reason === 'secret_in_video')
      out.push(
        'No video: the video showed a test secret, so it was left out.',
        '',
      );
    // The GIF links to the run page; without it, this line does.
    out.push(
      demo.gifUrl || videos.length > 0
        ? 'Full video and examples on the run page.'
        : `[Full video and examples on the run page](${runUrl}#demo).`,
    );
    if (v.plan) out.push('', v.plan);
  }
  for (const x of v.api) out.push('', `**${x.title}**`, '', apiBlock(x));
  for (const x of v.cli) out.push('', `**${x.title}**`, '', cliBlock(x));
  if (v.mocked.length > 0) out.push('', `Mocked: ${v.mocked.join('; ')}`);
  for (const p of v.problems) out.push('', `Didn't work as described: ${p}`);
  if (v.demoFileSkipped)
    out.push('', `.gx/demo.md wasn't added: ${v.demoFileSkipped}.`);
  return out;
}

/** What the checks ran, and the tests that already failed before the run. */
export function checksSection(baseline: BaselineFailure[]): string[] {
  if (baseline.length === 0)
    return ['Install, build, lint and tests ran, and every test passed before the run.'];
  const names = baseline.map((b) =>
    b.secrets.length > 0
      ? `${b.name} (needs ${b.secrets.map((s) => `\`${s}\``).join(', ')})`
      : b.name,
  );
  return [
    `${baseline.length} ${baseline.length === 1 ? 'test' : 'tests'} already failed before the run: ${names.join(', ')}`,
    '',
    'Install, build, lint and the other tests ran. A check passes when it fails nothing outside those.',
  ];
}
