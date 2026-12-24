import type { PlannedSlice, PlannedTask } from '@graph-execution-cloud/contracts';
import { QuestionOption } from '@graph-execution-cloud/contracts';
import { z } from 'zod';
import { testCaseProblems } from '../engine/validate-tasks.js';
import { git } from '../git.js';
import { log } from '../log.js';
import { restoreRepos, snapshotRepos } from './repo-guard.js';
import { fillPrompt, loadPrompt, runAgentJson } from './agent-cli.js';
import { type RealAgentOptions, aiWaitOptions } from './real-setup-agent.js';
import type { DraftQuestion, Planner, PlannedTestCase, PlanResult } from './types.js';

type PlanInput = Parameters<Planner['plan']>[0];

/** 30 minutes: the planner explores the repos with read and search tools, which takes read time on large repos. */
export const PLAN_TIMEOUT_MS = 30 * 60_000;
/** Lines of each repo's file tree in the prompt. */
export const TREE_LINES = 400;

const Question = z.object({
  prompt: z.string().min(1),
  reason: z.string().default(''),
  options: z
    .array(QuestionOption)
    .min(2)
    .max(4)
    .refine(
      (o) => o.filter((x) => x.recommended).length === 1,
      'Exactly one option must be recommended.',
    )
    .refine(
      (o) => new Set(o.map((x) => x.id)).size === o.length,
      'Option ids must be distinct.',
    ),
  recommendationReason: z.string().default(''),
});

/** A slice of the plan (stacked-slices PRD §7.3), when the planner is asked to slice. */
const ReplySlice = z.object({
  seq: z.number().int().min(1),
  title: z.string().min(1),
  summary: z.string().default(''),
  /** The slice's part of the PRD: its goals, requirements and tests (R8). */
  prdExcerpt: z.string().optional(),
  parent: z.number().int().nullable().default(null),
  /** Why its tasks belong together and why it isn't merged with a sibling; logged. */
  reason: z.string().optional(),
});

/** What the planner's model replies. `slices` and each `slice` only count when slicing. */
export const PlannerReply = z.object({
  tasks: z
    .array(
      z.object({
        seq: z.number().int().min(1),
        repo: z.string().min(1),
        title: z.string().min(1),
        spec: z.string().min(1),
        dependsOn: z.array(z.number().int()).default([]),
        slice: z.number().int().optional(),
        /** Repo-relative paths the task expects to change. */
        files: z.array(z.string()).optional(),
      }),
    )
    .default([]),
  /**
   * The test plan, from the PRD's Test plan. Loosely typed on purpose: `testPlanProblems` checks
   * the cases with graph-execution's own rules, so the planner gets those rules' messages back.
   */
  testCases: z
    .array(
      z.object({
        id: z.string(),
        title: z.string(),
        steps: z.array(z.string()),
        expected: z.string(),
        repo: z.string(),
        slice: z.number().int().optional(),
      }),
    )
    .default([]),
  slices: z.array(ReplySlice).optional(),
  tooVague: z.object({ questions: z.array(Question).min(1) }).optional(),
});
export type PlannerReply = z.infer<typeof PlannerReply>;

/** Drops `slices` and every `slice`, `files` and `reason` from a raw reply, so an unsliced run ignores them whatever they hold. */
function withoutSlices(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const { slices: _slices, ...rest } = raw as Record<string, unknown>;
  const strip = (list: unknown) =>
    Array.isArray(list)
      ? list.map((x) => {
          if (!x || typeof x !== 'object') return x;
          const { slice: _slice, files: _files, reason: _reason, ...other } = x as Record<string, unknown>;
          return other;
        })
      : list;
  return { ...rest, tasks: strip(rest.tasks), testCases: strip(rest.testCases) };
}

/** The schema of the planner's reply: without slicing, `slices` and `slice` are ignored. */
export function plannerReplySchema(slicing: boolean): z.ZodType<PlannerReply> {
  return slicing ? PlannerReply : (z.preprocess(withoutSlices, PlannerReply) as unknown as z.ZodType<PlannerReply>);
}

/**
 * The plan's problems: unknown repos, duplicate or unknown `seq`s, cycles, cross-repo dependencies,
 * and with `slicing` the slice rules (stacked-slices PRD §7.3, `sliceProblems`).
 */
export function planProblems(
  reply: PlannerReply,
  repos: string[],
  mayAsk: boolean,
  slicing = false,
): string | null {
  const asks = Boolean(reply.tooVague);
  if (asks && mayAsk) return null;
  if (asks && reply.tasks.length === 0)
    return 'The questions are already answered: reply with tasks now.';
  if (reply.tasks.length === 0) return 'The plan has no tasks.';
  const bySeq = new Map<number, PlannerReply['tasks'][number]>();
  for (const t of reply.tasks) {
    if (bySeq.has(t.seq)) return `Two tasks have seq ${t.seq}.`;
    if (!repos.includes(t.repo))
      return `Task ${t.seq} names the repo "${t.repo}", which isn't one of: ${repos.join(', ')}.`;
    bySeq.set(t.seq, t);
  }
  for (const t of reply.tasks) {
    for (const d of t.dependsOn) {
      const dep = bySeq.get(d);
      if (!dep) return `Task ${t.seq} depends on unknown task ${d}.`;
      if (d === t.seq) return `Task ${t.seq} depends on itself.`;
      if (dep.repo !== t.repo) {
        return `Task ${t.seq} (${t.repo}) depends on task ${d} (${dep.repo}): dependencies across repos aren't allowed.`;
      }
    }
  }
  const state = new Map<number, 'visiting' | 'done'>();
  const visit = (seq: number): boolean => {
    if (state.get(seq) === 'done') return false;
    if (state.get(seq) === 'visiting') return true;
    state.set(seq, 'visiting');
    const cyclic = bySeq.get(seq)!.dependsOn.some(visit);
    state.set(seq, 'done');
    return cyclic;
  };
  for (const seq of bySeq.keys())
    if (visit(seq)) return 'The dependencies have a cycle.';
  return slicing ? sliceProblems(reply) : null;
}

/**
 * The slice rules (stacked-slices PRD §7.3): at least one slice, unique `seq`s, known parents
 * without a cycle, every task and case in a known slice, no slice without tasks, and a task
 * depends only on tasks of its own slice or an ancestor slice.
 */
export function sliceProblems(reply: PlannerReply): string | null {
  const slices = reply.slices ?? [];
  if (slices.length === 0) return 'The plan has no slices.';
  const parentOf = new Map<number, number | null>();
  for (const s of slices) {
    if (parentOf.has(s.seq)) return `Two slices have seq ${s.seq}.`;
    parentOf.set(s.seq, s.parent);
  }
  for (const s of slices)
    if (s.parent !== null && !parentOf.has(s.parent))
      return `Slice ${s.seq} has unknown parent ${s.parent}.`;
  // A slice and its ancestors; a walk longer than the slice count goes round a cycle.
  const lineage = new Map<number, Set<number>>();
  for (const s of slices) {
    const seen = new Set<number>();
    for (let at: number | null = s.seq; at !== null; at = parentOf.get(at) ?? null) {
      if (seen.has(at)) return "The slices' parents have a cycle.";
      seen.add(at);
    }
    lineage.set(s.seq, seen);
  }
  for (const t of reply.tasks) {
    if (t.slice === undefined) return `Task ${t.seq} has no slice.`;
    if (!parentOf.has(t.slice)) return `Task ${t.seq} names unknown slice ${t.slice}.`;
  }
  for (const [i, c] of reply.testCases.entries()) {
    if (c.slice === undefined) return `testCases.${i}.slice: the case has no slice.`;
    if (!parentOf.has(c.slice)) return `testCases.${i}.slice: unknown slice ${c.slice}.`;
  }
  for (const s of slices)
    if (!reply.tasks.some((t) => t.slice === s.seq)) return `Slice ${s.seq} has no tasks.`;
  const sliceOf = new Map(reply.tasks.map((t) => [t.seq, t.slice!]));
  for (const t of reply.tasks) {
    const a = t.slice!;
    for (const d of t.dependsOn) {
      const b = sliceOf.get(d)!;
      if (!lineage.get(a)!.has(b))
        return `Task ${t.seq} (slice ${a}) depends on task ${d} (slice ${b}), which isn't in slice ${a} or below it.`;
    }
  }
  return overlapProblem(slices, lineage, reply.tasks);
}

/**
 * Two slices that change the same file of the same repo must be parent and child (R8): slices
 * where neither is an ancestor of the other may not declare a shared file in `files`.
 */
function overlapProblem(
  slices: { seq: number }[],
  lineage: Map<number, Set<number>>,
  tasks: { repo: string; slice?: number; files?: string[] }[],
): string | null {
  const key = (repo: string, file: string) => `${repo}\0${file.trim().replace(/^\.\//, '')}`;
  const filesOf = new Map<number, Set<string>>();
  for (const t of tasks) {
    if (t.slice === undefined) continue;
    const set = filesOf.get(t.slice) ?? new Set<string>();
    for (const f of t.files ?? []) if (f.trim()) set.add(key(t.repo, f));
    filesOf.set(t.slice, set);
  }
  const seqs = slices.map((s) => s.seq).sort((x, y) => x - y);
  for (const [i, a] of seqs.entries()) {
    for (const b of seqs.slice(i + 1)) {
      if (lineage.get(a)!.has(b) || lineage.get(b)!.has(a)) continue;
      const shared = [...(filesOf.get(a) ?? [])].filter((k) => filesOf.get(b)?.has(k));
      if (shared.length > 0) {
        const [repo, file] = shared[0]!.split('\0');
        return `Slices ${a} and ${b} both change ${file} (${repo}) but are not parent and child: make one the parent of the other, or put the work in one slice.`;
      }
    }
  }
  return null;
}

/** Where a test case may go besides a repo: the joint plan, checking the repos together. */
export const JOINT = 'joint';

/**
 * The test cases' problems: graph-execution's `test-plan.json` rules (unique ids matching
 * `[A-Za-z0-9_-]+`, non-empty title, steps and expected, `must` or `should`), and a `repo` that's
 * one of the run's repos or `joint`.
 */
export function testPlanProblems(cases: PlannerReply['testCases'], repos: string[]): string | null {
  const problems = testCaseProblems(cases.map((c) => ({ id: c.id, title: c.title, steps: c.steps, expected: c.expected }))).map((p) => `testCases: ${p.replace(/\bcases\./g, 'testCases.')}`);
  cases.forEach((c, i) => {
    if (c.repo !== JOINT && !repos.includes(c.repo)) {
      problems.push(`testCases.${i}.repo: "${c.repo}" isn't one of: ${[...repos, JOINT].join(', ')}`);
    }
  });
  return problems.length > 0 ? problems.join('\n') : null;
}

function toDraft(q: z.infer<typeof Question>): DraftQuestion {
  return {
    kind: 'clarify',
    prompt: q.prompt,
    reason: q.reason,
    evidence: null,
    options: q.options,
    recommendationReason: q.recommendationReason,
  };
}

/**
 * The planner (PRD 7.7): the run's CLI (Claude Code or Codex) breaks the PRD into tracer-bullet tasks, each in one repo,
 * with no dependencies across repos. A PRD that's too vague gives questions first. The reply is checked in code, and retried once when it breaks a rule.
 */
export class RealPlanner implements Planner {
  constructor(private readonly opts: RealAgentOptions) {}

  async plan(input: PlanInput): Promise<PlanResult> {
    if (input.repos.length === 0)
      throw new Error('The run has no repos to plan for');
    const answers = input.answers ?? [];
    const mayAsk = answers.length === 0 && !input.feedback;
    // The run's `slicePrs`: without it the plan has no slices and the plan phase wraps the tasks in one.
    const slicing = input.slicing;
    const trees = await Promise.all(input.repos.map((r) => fileTree(r.dir)));
    const prompt = fillPrompt(loadPrompt('plan'), {
      repos: input.repos
        .map(
          (r, i) =>
            `### ${r.fullName}\n\nPath: ${r.dir} (read it with your read and search tools)\n\n\`\`\`\n${trees[i]}\n\`\`\``,
        )
        .join('\n\n'),
      prd: input.prd,
      answers: answers.length
        ? `## Answers to earlier questions\n\n${answers.map((a) => `- ${a.prompt} **${a.answer}**`).join('\n')}\n\nDon't ask again: plan with these answers.`
        : '',
      feedback: input.feedback?.trim()
        ? `## Feedback on the previous task list\n\n${input.feedback.trim()}\n\nPlan again, taking the feedback into account. Don't ask questions.`
        : '',
      slices: slicing
        ? loadPrompt(input.prSize === 'bigger' ? 'plan-slices-bigger' : 'plan-slices')
        : '',
    });
    const names = input.repos.map((r) => r.fullName);
    const snapshot = await snapshotRepos(input.repos);
    let reply: PlannerReply;
    try {
      reply = await runAgentJson(plannerReplySchema(slicing), {
        agent: 'planner',
        prompt,
        cwd: this.opts.workdir,
        provider: this.opts.provider ?? 'claude',
        ...(this.opts.model ? { model: this.opts.model } : {}),
        timeoutMs: this.opts.timeoutMs ?? PLAN_TIMEOUT_MS,
        tools: 'read-only',
        secrets: this.opts.secrets(),
        ...(this.opts.home ? { home: this.opts.home } : {}),
        ...(this.opts.env ? { env: this.opts.env } : {}),
        ...aiWaitOptions(this.opts, 'planner'),
        check: (r) => replyProblems(r, names, mayAsk, slicing),
      });
    } finally {
      await restoreRepos(snapshot);
    }

    if (mayAsk && reply.tooVague) {
      return {
        kind: 'questions',
        questions: reply.tooVague.questions.map(toDraft),
      };
    }

    return planResult(reply, input.repos, slicing);
  }
}

/** Every problem of a reply the planner gets back: the plan's (`planProblems`), then its test cases'. */
export function replyProblems(
  reply: PlannerReply,
  repos: string[],
  mayAsk: boolean,
  slicing: boolean,
): string | null {
  return (
    planProblems(reply, repos, mayAsk, slicing) ??
    (mayAsk && reply.tooVague ? null : testPlanProblems(reply.testCases, repos))
  );
}

/**
 * A valid reply's tasks, test cases and (with `slicing`) slices, by run repo id. A slice's `repos`
 * are the run repos of its tasks, in the run's repo order.
 */
export function planResult(
  reply: PlannerReply,
  repos: { runRepoId: string; fullName: string }[],
  slicing: boolean,
): Extract<PlanResult, { kind: 'tasks' }> {
  const repoId = new Map(repos.map((r) => [r.fullName, r.runRepoId]));
  const tasks: PlannedTask[] = [...reply.tasks]
    .sort((a, b) => a.seq - b.seq)
    .map((t) => ({
      engineTaskId: String(t.seq),
      runRepoId: repoId.get(t.repo)!,
      title: t.title,
      spec: t.spec,
      dependsOn: t.dependsOn.map(String),
      ...(slicing && t.slice !== undefined ? { sliceSeq: t.slice } : {}),
    }));
  const testCases: PlannedTestCase[] = reply.testCases.map((c) => ({
    id: c.id,
    title: c.title,
    steps: [...c.steps],
    expected: c.expected,
    runRepoId: c.repo === JOINT ? null : repoId.get(c.repo)!,
    ...(slicing && c.slice !== undefined ? { slice: c.slice } : {}),
  }));
  if (!slicing) return { kind: 'tasks', tasks, testCases };
  const slices: PlannedSlice[] = [...(reply.slices ?? [])]
    .sort((a, b) => a.seq - b.seq)
    .map((sl) => {
      const used = new Set(reply.tasks.filter((t) => t.slice === sl.seq).map((t) => t.repo));
      return {
        seq: sl.seq,
        title: sl.title,
        summary: sl.summary,
        parentSeq: sl.parent,
        ...(sl.prdExcerpt?.trim() ? { prdExcerpt: sl.prdExcerpt.trim() } : {}),
        repos: repos.filter((r) => used.has(r.fullName)).map((r) => r.runRepoId),
      };
    });
  log.info('planned slices', {
    slices: [...(reply.slices ?? [])]
      .sort((a, b) => a.seq - b.seq)
      .map((sl) => ({
        seq: sl.seq,
        parent: sl.parent,
        tasks: reply.tasks.filter((t) => t.slice === sl.seq).length,
        reason: sl.reason,
      })),
  });
  return { kind: 'tasks', tasks, testCases, slices };
}

/** The repo's tracked files, at most `TREE_LINES` of them. */
async function fileTree(dir: string): Promise<string> {
  try {
    const files = (await git(['ls-files'], { cwd: dir }))
      .split('\n')
      .filter(Boolean);
    const shown = files.slice(0, TREE_LINES);
    return files.length > shown.length
      ? `${shown.join('\n')}\n… and ${files.length - shown.length} more files`
      : shown.join('\n');
  } catch (err) {
    log.warn('could not list the repo’s files for the planner', {
      dir,
      error: String(err),
    });
    return '(not available)';
  }
}
