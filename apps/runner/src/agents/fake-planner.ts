import { log } from '../log.js';
import {
  JOINT,
  planResult,
  sliceProblems,
  type PlannerReply,
} from './real-planner.js';
import {
  scenarioClarify,
  scenarioPhaseDelay,
  type FakeScenario,
} from './scenario.js';
import type {
  DraftQuestion,
  Planner,
  PlannedTestCase,
  PlanResult,
} from './types.js';

type PlanInput = Parameters<Planner['plan']>[0];

const OPTION_IDS = ['a', 'b', 'c', 'd'] as const;

/** The PRD's `## ` sections (heading = title, the text until the next one = spec). */
export function prdSections(prd: string): { title: string; spec: string }[] {
  const sections: { title: string; lines: string[] }[] = [];
  for (const line of prd.split('\n')) {
    if (line.startsWith('## '))
      sections.push({ title: line.slice(3).trim(), lines: [] });
    else sections.at(-1)?.lines.push(line);
  }
  if (sections.length === 0)
    return [{ title: 'Build the PRD', spec: prd.trim() }];
  return sections.map((s) => ({
    title: s.title,
    spec: s.lines.join('\n').trim(),
  }));
}

/** The sections every PRD has (the server's heading precheck): background, not work to plan. */
const REQUIRED_HEADINGS =
  /^(problem|goals|non-goals|out of scope|user stories|requirements|success criteria|acceptance criteria|test plan|test scenarios|e2e tests)$/i;

/** The PRD's sections that are work: the required ones only describe it (all of them, when nothing else is left). */
function workSections(prd: string): { title: string; spec: string }[] {
  const all = prdSections(prd);
  const work = all.filter(
    (s) => !REQUIRED_HEADINGS.test(s.title.replace(/^[\d.\s]+/, '').trim()),
  );
  return work.length > 0 ? work : all;
}

/** Headings the PRD gate accepts for the test plan (PRD 7.3). */
const TEST_PLAN_HEADING = /^(test plan|test scenarios|e2e tests)$/i;

/**
 * The scenarios of the PRD's Test plan section: one per `### ` heading in it (its list items are
 * the steps, an `Expected: …` line the expected result), or the whole section as one scenario.
 * None without the section.
 */
export function prdTestScenarios(
  prd: string,
): { title: string; steps: string[]; expected: string }[] {
  const section = prdSections(prd).find((s) =>
    TEST_PLAN_HEADING.test(s.title.replace(/^[\d.\s]+/, '').trim()),
  );
  if (!section || !section.spec) return [];
  // Text before the first `###` (or the whole section without one) is its own scenario.
  const groups: { title: string; lines: string[] }[] = [
    { title: 'The test plan', lines: [] },
  ];
  for (const line of section.spec.split('\n')) {
    if (line.startsWith('### '))
      groups.push({
        title: line.slice(4).trim() || 'The test plan',
        lines: [],
      });
    else groups.at(-1)!.lines.push(line);
  }
  return groups
    .filter((g, i) => i > 0 || g.lines.some((l) => l.trim()))
    .map((g) => {
      const expectedOf = (l: string) =>
        /^\s*(?:[-*]\s+)?\**expected\**:\**\s*(.+)$/i.exec(l)?.[1]?.trim();
      const expected = g.lines.map(expectedOf).find(Boolean);
      const steps = g.lines
        .filter((l) => !expectedOf(l))
        .map((l) => /^\s*(?:[-*]|\d+[.)])\s+(.+)$/.exec(l)?.[1]?.trim() ?? '')
        .filter(Boolean);
      return {
        title: g.title,
        steps:
          steps.length > 0 ? steps : [`Follow the PRD's test plan: ${g.title}`],
        expected: expected ?? 'It works as the PRD describes',
      };
    });
}

/** A clarify question with options `a`–`d`, the first recommended. */
function clarifyQuestion(
  prompt: string,
  labels: string[],
  reason: string,
): DraftQuestion {
  return {
    kind: 'clarify',
    prompt,
    reason,
    evidence: null,
    options: labels.slice(0, 4).map((label, i) => ({
      id: OPTION_IDS[i]!,
      label,
      detail: '',
      recommended: i === 0,
    })),
    recommendationReason: 'It keeps closest to what the PRD says.',
  };
}

/** The first line of the feedback, as a task title of at most 80 characters. */
function feedbackTitle(feedback: string): string {
  const line = feedback.trim().split('\n')[0]!.trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/**
 * Deterministic planner: one task per `## ` section of the PRD (or `scenario.tasks` tasks),
 * any number of them. Task 1 is the root and every other task depends on it, so they run in
 * parallel (with `scenario.chain`, each task depends on the one before); the tasks go to the
 * run's repos in turn.
 *
 * Before any answers it asks `scenario.clarify`'s questions. Answers are added to every task's
 * spec. Feedback adds one task titled after it. The PRD's Test plan gives the test cases
 * (`testCases`).
 *
 * With `slicing` it plans slices (`planSlices`: one slice holding every task when the scenario has
 * no `slices`) and checks them with the real planner's slice rules, sending a broken first reply
 * (`scenario.invalidSlicesFirst`) back once, as the real planner's retry does. `prSize` changes
 * nothing here. Without `slicing` it returns the same tasks and test cases without slices, and
 * the plan phase wraps them in one slice.
 */
export class FakePlanner implements Planner {
  /** The problems each rejected reply was sent back with, oldest first. */
  readonly rejected: string[] = [];

  constructor(
    private readonly scenario: FakeScenario | null = null,
    /** Called once per plan, before planning: the fake's LLM call. */
    private readonly callLlm: () => Promise<void> = async () => {},
  ) {}

  async plan(input: PlanInput): Promise<PlanResult> {
    if (input.repos.length === 0)
      throw new Error('The run has no repos to plan for');
    // `slowPhase: planning`: the run stays in planning a while.
    const delay = scenarioPhaseDelay(this.scenario, 'planning');
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    await this.callLlm();
    const sections = workSections(input.prd);
    const answers = input.answers ?? [];

    if (answers.length === 0) {
      const questions = scenarioClarify(this.scenario).map((c) =>
        clarifyQuestion(
          c.prompt,
          c.options,
          'The PRD doesn’t say, and the tasks depend on it.',
        ),
      );
      if (questions.length > 0) return { kind: 'questions', questions };
    }

    const decided = answers.map((a) => `- ${a.prompt} ${a.answer}`).join('\n');
    return this.planSlices(input, sections, decided);
  }

  /**
   * One `must` case `TP-<k>` per scenario of the PRD's Test plan, none without one (or with
   * `scenario.testCases: false`). With several repos they go to each repo in turn, then `joint`.
   */
  private testCases(prd: string, repos: PlanInput['repos']): PlannedTestCase[] {
    if (this.scenario?.testCases === false) return [];
    const targets: (string | null)[] =
      repos.length > 1
        ? [...repos.map((r) => r.runRepoId), null]
        : [repos[0]!.runRepoId];
    return prdTestScenarios(prd).map((s, i) => ({
      id: `TP-${i + 1}`,
      title: s.title,
      steps: s.steps,
      expected: s.expected,
      runRepoId: targets[i % targets.length]!,
    }));
  }

  /**
   * A sliced plan: `scenario.slices` (each task in its slice's repos in turn, depending on the
   * slice's first task in the same repo, or the one before with `scenario.chain`; `testCases`
   * `must` cases, one per task by default), or else one slice holding the usual tasks and cases.
   * The reply goes through the real slice rules; `scenario.invalidSlicesFirst` breaks the first one.
   */
  private planSlices(
    input: PlanInput,
    sections: { title: string; spec: string }[],
    decided: string,
  ): PlanResult {
    const valid = this.sliceReply(input, sections, decided);
    if (!input.slicing) return planResult(valid, input.repos, false);
    const broken = this.scenario?.invalidSlicesFirst;
    const replies = broken ? [breakSlices(valid, broken), valid] : [valid];
    let problem: string | null = null;
    for (const [i, reply] of replies.entries()) {
      problem = sliceProblems(reply);
      if (!problem) return planResult(reply, input.repos, true);
      this.rejected.push(problem);
      log.warn('the agent’s reply doesn’t match its schema', {
        agent: 'planner',
        attempt: i + 1,
        problem,
      });
    }
    throw new Error(`The planner agent's reply was invalid twice: ${problem}`);
  }

  /** The valid sliced reply, in the real planner's reply shape (repos by full name). */
  private sliceReply(
    input: PlanInput,
    sections: { title: string; spec: string }[],
    decided: string,
  ): PlannerReply {
    const names = input.repos.map((r) => r.fullName);
    const withDecided = (spec: string) =>
      decided ? `${spec}\n\nDecided before planning:\n${decided}`.trim() : spec;
    const feedback = input.feedback?.trim();
    const wanted = this.scenario?.slices;
    if (!wanted) {
      const base = this.plannedTasksUnsliced(input, sections);
      const tasks: PlannerReply['tasks'] = base.map((t, i) => ({
        seq: i + 1,
        repo: names[i % names.length]!,
        title: t.title,
        spec: withDecided(t.spec),
        dependsOn: this.dependsOn(i + 1).map(Number),
        slice: 1,
      }));
      if (feedback) {
        const k = tasks.length + 1;
        tasks.push({
          seq: k,
          repo: names[(k - 1) % names.length]!,
          title: feedbackTitle(feedback),
          spec: feedback,
          dependsOn: this.dependsOn(k).map(Number),
          slice: 1,
        });
      }
      const repoName = new Map(
        input.repos.map((r) => [r.runRepoId, r.fullName]),
      );
      const testCases = this.testCases(input.prd, input.repos).map((c) => ({
        id: c.id,
        title: c.title,
        steps: c.steps,
        expected: c.expected,
        repo: c.runRepoId === null ? JOINT : repoName.get(c.runRepoId)!,
        slice: 1,
      }));
      const title = /^# (.+)$/m.exec(input.prd)?.[1]?.trim() || 'The feature';
      return {
        slices: [
          {
            seq: 1,
            title,
            summary: 'Everything the PRD asks for.',
            parent: null,
            prdExcerpt: input.prd,
          },
        ],
        tasks,
        testCases,
      };
    }

    const repoOf = (r: string | number): string => {
      if (typeof r === 'number') return names[r % names.length]!;
      const found = names.find((n) => n === r || n.split('/').pop() === r);
      if (!found)
        throw new Error(
          `The scenario's slice names the repo "${r}", which isn't one of: ${names.join(', ')}`,
        );
      return found;
    };
    const tasks: PlannerReply['tasks'] = [];
    const testCases: PlannerReply['testCases'] = [];
    for (const sl of wanted) {
      const repos = (sl.repos ?? names).map(repoOf);
      const own: PlannerReply['tasks'] = [];
      for (let j = 0; j < sl.tasks; j++) {
        const seq = tasks.length + 1;
        const repo = repos[j % repos.length]!;
        const sameRepo = own.filter((t) => t.repo === repo);
        const dep = this.scenario?.chain ? sameRepo.at(-1) : sameRepo[0];
        const section = sections[seq - 1] ?? {
          title: `Task ${seq}`,
          spec: `Part ${seq} of the PRD.`,
        };
        const task = {
          seq,
          repo,
          title: section.title,
          spec: withDecided(section.spec),
          dependsOn: dep ? [dep.seq] : [],
          slice: sl.seq,
          ...(sl.files?.[j] ? { files: sl.files[j] } : {}),
        };
        own.push(task);
        tasks.push(task);
      }
      if (this.scenario?.testCases === false) continue;
      const count = sl.testCases ?? sl.tasks;
      for (let j = 0; j < count; j++) {
        testCases.push({
          id: `TP-${testCases.length + 1}`,
          title: `${sl.title ?? `Slice ${sl.seq}`}: check ${j + 1}`,
          steps: [`Check what slice ${sl.seq} builds`],
          expected: 'It works as the PRD describes',
          repo: repos[j % repos.length]!,
          slice: sl.seq,
        });
      }
    }
    if (feedback) {
      tasks.push({
        seq: tasks.length + 1,
        repo: names[0]!,
        title: feedbackTitle(feedback),
        spec: feedback,
        dependsOn: [],
        slice: wanted[0]!.seq,
      });
    }
    return {
      slices: wanted.map((sl) => ({
        seq: sl.seq,
        title: sl.title ?? `Slice ${sl.seq}`,
        summary: sl.summary ?? `What slice ${sl.seq} builds works.`,
        parent: sl.parent ?? null,
        prdExcerpt: `Slice ${sl.seq}${sl.title ? ` (${sl.title})` : ''}: ${sl.summary ?? `what slice ${sl.seq} builds works.`}`,
        ...(sl.reason ? { reason: sl.reason } : {}),
      })),
      tasks,
      testCases,
    };
  }

  /** The one-slice plan's tasks (before feedback): one per section, or `scenario.tasks`. */
  private plannedTasksUnsliced(
    input: PlanInput,
    sections: { title: string; spec: string }[],
  ): { title: string; spec: string }[] {
    const wanted = Math.max(0, this.scenario?.tasks ?? sections.length);
    return Array.from(
      { length: wanted },
      (_, i) =>
        sections[i] ?? {
          title: `Task ${i + 1}`,
          spec: `Part ${i + 1} of the PRD.`,
        },
    );
  }

  /** Task `k`'s dependencies: none for the root, else task 1 (or the one before, with `scenario.chain`). */
  private dependsOn(k: number): string[] {
    return k === 1 ? [] : [this.scenario?.chain ? String(k - 1) : '1'];
  }
}

/** A copy of a valid sliced reply that breaks one slice rule (`scenario.invalidSlicesFirst`). */
export function breakSlices(
  reply: PlannerReply,
  how: NonNullable<FakeScenario['invalidSlicesFirst']>,
): PlannerReply {
  const copy: PlannerReply = structuredClone(reply);
  const slices = copy.slices ?? [];
  const nextSeq = Math.max(0, ...slices.map((s) => s.seq)) + 1;
  switch (how) {
    case 'missing':
      delete copy.slices;
      break;
    case 'unknownParent':
      slices.at(-1)!.parent = nextSeq;
      break;
    case 'cycle':
      if (slices.length >= 2) {
        slices[0]!.parent = slices[1]!.seq;
        slices[1]!.parent = slices[0]!.seq;
      } else slices[0]!.parent = slices[0]!.seq;
      break;
    case 'emptySlice':
      slices.push({
        seq: nextSeq,
        title: 'Nothing yet',
        summary: '',
        parent: null,
      });
      break;
    case 'siblingDependency': {
      // A new root slice whose task depends on the first task, in a slice that isn't its ancestor.
      const first = copy.tasks[0]!;
      slices.push({
        seq: nextSeq,
        title: 'Sibling',
        summary: '',
        parent: null,
      });
      copy.tasks.push({
        seq: Math.max(...copy.tasks.map((t) => t.seq)) + 1,
        repo: first.repo,
        title: 'Build on a sibling',
        spec: 'Uses what the first task builds.',
        dependsOn: [first.seq],
        slice: nextSeq,
      });
      break;
    }
  }
  return copy;
}
