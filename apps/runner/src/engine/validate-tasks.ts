import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A port of `.claude/skills/to-tasks/validate-tasks.mjs`: the rules graph-execution applies to a
 * task folder (`*.json` files of `{ id, content, dependencies?, validate? }`, plus an optional
 * `test-plan.json`). Graph rules run only once every file has a valid shape.
 */

export const TEST_PLAN_FILE = 'test-plan.json';

export interface TaskFile {
  id: string;
  content: string;
  dependencies: string[];
  validate?: string[] | false | null;
}

/** Orders ids naturally ("2" before "10"), falling back to code-unit order for ties like "01"/"1". */
const byId = (a: string, b: string) =>
  a.localeCompare(b, 'en', { numeric: true }) || (a < b ? -1 : a > b ? 1 : 0);

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Schema problems of one parsed file, mirroring the engine's task schema. */
export function shapeProblems(json: unknown): string[] {
  if (typeof json !== 'object' || json === null || Array.isArray(json))
    return ['not a JSON object'];
  const o = json as Record<string, unknown>;
  const problems: string[] = [];
  if (typeof o.id !== 'string' || o.id.length === 0)
    problems.push('"id" must be a non-empty string');
  if (typeof o.content !== 'string' || o.content.length === 0)
    problems.push('"content" must be a non-empty string');
  if (o.dependencies !== undefined && !isStringArray(o.dependencies))
    problems.push('"dependencies" must be an array of strings');
  if (
    o.validate !== undefined &&
    o.validate !== null &&
    o.validate !== false &&
    !isStringArray(o.validate)
  ) {
    problems.push('"validate" must be an array of strings, false or null');
  }
  return problems;
}

interface Loaded {
  file: string;
  id: string;
  dependencies: string[];
}

function loadTasks(dir: string): { tasks: Loaded[]; problems: string[] } {
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter(
        (e) =>
          e.isFile() && e.name.endsWith('.json') && e.name !== TEST_PLAN_FILE,
      )
      .map((e) => e.name)
      .sort();
  } catch (err) {
    return {
      tasks: [],
      problems: [
        `cannot read tasks directory ${dir}: ${(err as Error).message}`,
      ],
    };
  }
  if (names.length === 0)
    return { tasks: [], problems: [`no task files found in ${dir}`] };
  const tasks: Loaded[] = [];
  const problems: string[] = [];
  for (const file of names) {
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    } catch (err) {
      problems.push(`${file}: invalid JSON: ${(err as Error).message}`);
      continue;
    }
    const shape = shapeProblems(json);
    if (shape.length > 0) {
      for (const p of shape) problems.push(`${file}: invalid task: ${p}`);
      continue;
    }
    const t = json as TaskFile;
    tasks.push({ file, id: t.id, dependencies: t.dependencies ?? [] });
  }
  return { tasks, problems };
}

/** A `test-plan.json` case (graph-execution's README, "Test plans"). */
export interface TestPlanCase {
  id: string;
  title: string;
  steps: string[];
  expected: string;
  /** graph-execution requires one of `TEST_CASE_PRIORITIES` on every case. */
  priority: TestCasePriority;
  /** The slice the case belongs to, on a sliced run (graph-execution ignores it). */
  slice?: number;
}

/** The priorities graph-execution accepts on a `test-plan.json` case. */
export const TEST_CASE_PRIORITIES = ['must', 'should'] as const;
export type TestCasePriority = (typeof TEST_CASE_PRIORITIES)[number];

/** The whole `test-plan.json` file. */
export interface TestPlanFile {
  cases: TestPlanCase[];
}

/**
 * Problems of the cases of a test plan, by graph-execution's rules: ids match `[A-Za-z0-9_-]+`
 * and are unique; title, steps (each one) and expected are non-empty. The planner's cases have no
 * priority (the runner sets it when it writes the file), so `testPlanJsonProblems` checks that.
 * An empty list is fine here (the file needs at least one case, the planner doesn't).
 */
export function testCaseProblems(cases: unknown[]): string[] {
  const nonEmpty = (v: unknown) => typeof v === 'string' && v.length > 0;
  const issues: string[] = [];
  cases.forEach((c: unknown, i) => {
    const at = `cases.${i}`;
    if (typeof c !== 'object' || c === null || Array.isArray(c)) {
      issues.push(`${at}: not an object`);
      return;
    }
    const o = c as Record<string, unknown>;
    if (typeof o.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(o.id))
      issues.push(`${at}.id: must match [A-Za-z0-9_-]+`);
    if (!nonEmpty(o.title))
      issues.push(`${at}.title: must be a non-empty string`);
    if (
      !Array.isArray(o.steps) ||
      o.steps.length === 0 ||
      !o.steps.every(nonEmpty)
    ) {
      issues.push(
        `${at}.steps: must be a non-empty array of non-empty strings`,
      );
    }
    if (!nonEmpty(o.expected))
      issues.push(`${at}.expected: must be a non-empty string`);
  });
  if (issues.length > 0) return [`invalid test plan: ${issues.join('; ')}`];
  const seen = new Set<string>();
  const reported = new Set<string>();
  const problems: string[] = [];
  for (const { id } of cases as { id: string }[]) {
    if (seen.has(id) && !reported.has(id)) {
      reported.add(id);
      problems.push(`duplicate case id "${id}"`);
    }
    seen.add(id);
  }
  return problems;
}

/** Problems of a parsed `test-plan.json`. */
export function testPlanJsonProblems(json: unknown): string[] {
  const cases = (json as { cases?: unknown } | null)?.cases;
  if (
    typeof json !== 'object' ||
    json === null ||
    Array.isArray(json) ||
    !Array.isArray(cases) ||
    cases.length === 0
  ) {
    return [
      `${TEST_PLAN_FILE}: invalid test plan: "cases" must be a non-empty array`,
    ];
  }
  const problems = testCaseProblems(cases);
  const badPriority = cases.flatMap((c: unknown, i) => {
    const priority = (c as { priority?: unknown } | null)?.priority;
    return (TEST_CASE_PRIORITIES as readonly unknown[]).includes(priority)
      ? []
      : [`cases.${i}.priority: must be "must" or "should"`];
  });
  if (badPriority.length > 0)
    problems.unshift(`invalid test plan: ${badPriority.join('; ')}`);
  return problems.map((p) => `${TEST_PLAN_FILE}: ${p}`);
}

/** Problems of the optional `<dir>/test-plan.json` (none without the file). */
export function testPlanFileProblems(dir: string): string[] {
  let raw: string;
  try {
    raw = readFileSync(join(dir, TEST_PLAN_FILE), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    return [`${TEST_PLAN_FILE}: cannot read: ${(err as Error).message}`];
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    return [`${TEST_PLAN_FILE}: invalid JSON: ${(err as Error).message}`];
  }
  return testPlanJsonProblems(json);
}

/** DFS over known, non-self edges; returns one cycle as `[a, b, c, a]`, or null. */
function findCycle(tasks: Loaded[], ids: Set<string>): string[] | null {
  const edges = new Map<string, string[]>();
  for (const task of tasks) {
    const deps = task.dependencies.filter((d) => d !== task.id && ids.has(d));
    edges.set(task.id, [...(edges.get(task.id) ?? []), ...deps]);
  }
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    state.set(id, 'visiting');
    stack.push(id);
    for (const next of [...(edges.get(id) ?? [])].sort(byId)) {
      const s = state.get(next);
      if (s === 'visiting') return [...stack.slice(stack.indexOf(next)), next];
      if (s === undefined) {
        const found = visit(next);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(id, 'done');
    return null;
  };
  for (const id of [...edges.keys()].sort(byId)) {
    if (state.get(id) === undefined) {
      const found = visit(id);
      if (found) return found;
    }
  }
  return null;
}

/** Duplicate ids, unknown and self dependencies, and one cycle. */
function graphProblems(tasks: Loaded[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const duplicates = new Set<string>();
  for (const task of tasks) {
    if (ids.has(task.id)) duplicates.add(task.id);
    ids.add(task.id);
  }
  for (const id of [...duplicates].sort(byId)) {
    const files = tasks.filter((t) => t.id === id).map((t) => t.file);
    problems.push(`${files.join(', ')}: duplicate task id "${id}"`);
  }
  for (const task of tasks) {
    for (const dep of task.dependencies) {
      if (dep === task.id)
        problems.push(`${task.file}: task "${task.id}" depends on itself`);
      else if (!ids.has(dep))
        problems.push(
          `${task.file}: task "${task.id}" depends on unknown task "${dep}"`,
        );
    }
  }
  const cycle = findCycle(tasks, ids);
  if (cycle) {
    const files = [
      ...new Set(cycle.map((id) => tasks.find((t) => t.id === id)!.file)),
    ];
    problems.push(
      `${files.join(', ')}: dependency cycle: ${cycle.join(' -> ')}`,
    );
  }
  return problems;
}

/** Number of layers when every task runs after its dependencies (Kahn's algorithm). */
function countLayers(tasks: Loaded[]): number {
  const remaining = new Map(tasks.map((t) => [t.id, new Set(t.dependencies)]));
  let layers = 0;
  while (remaining.size > 0) {
    const ready = [...remaining.keys()].filter(
      (id) => remaining.get(id)!.size === 0,
    );
    if (ready.length === 0) break;
    for (const id of ready) remaining.delete(id);
    for (const deps of remaining.values())
      for (const id of ready) deps.delete(id);
    layers++;
  }
  return layers;
}

export interface ValidationResult {
  ok: boolean;
  problems: string[];
  tasks: number;
  layers: number;
}

/** Validates a task folder like `node validate-tasks.mjs <dir>`. */
export function validateTasksDir(dir: string): ValidationResult {
  const { tasks, problems } = loadTasks(dir);
  if (problems.length === 0) problems.push(...graphProblems(tasks));
  problems.push(...testPlanFileProblems(dir));
  const ok = problems.length === 0;
  return {
    ok,
    problems,
    tasks: tasks.length,
    layers: ok ? countLayers(tasks) : 0,
  };
}
