/**
 * The only file that imports the `graph-execution` package.
 *
 * Approach: **the CLI, driven through its run folder.** The pinned package (2.0.8) has no
 * programmatic `startRun`; its `graph-execution/api` exports the escalation pieces (KAN-106/107:
 * `escalationRecordSchema`, `loadEscalations`, `resolutionSchema`, `applyResolution`) and
 * `CLI_PATH`. So `startRun`:
 *
 * - writes the engine config (`buildEngineConfig`) next to the clone, at
 *   `<workdir>/repos/<owner>/<repo>.gx-engine.config.json` (outside the clone, so no agent can
 *   commit it; inside the work folder, so the checkpoint keeps it). Never rewritten on `--resume`:
 *   the engine checks its hash;
 * - on a fresh start with a reviewers snapshot, writes it next to the config, at
 *   `<workdir>/repos/<owner>/<repo>.gx-reviewers.json`, and passes `--reviewers <file>`. Never on
 *   `--resume` (the CLI refuses it: the run keeps its own copy);
 * - spawns `node <CLI_PATH> <tasksDir> --spec <spec> --provider <p> --concurrency <n>
 *   --no-merge --escalation [--model m] --config <file>` in `workDir` (or
 *   `--resume --run <id> --no-merge`: the engine reuses the config file saved in its state), with
 *   `GRAPH_EXECUTION_RUN_ID` set so the run folder is known: `<workDir>/.graph-execution/<id>/`;
 * - reads events by polling that folder: `state.json` (task statuses), `escalations/E<n>.json`,
 *   and the engine's own graph (`readRunGraph`), passed on as it is when it changes;
 * - applies a resolution with `graph-execution resolve --run <id> --file <json>` (on a live run it
 *   goes through the run's in-process page);
 * - `abort()` is Ctrl+C (SIGINT, the state stays resumable). 
 *
 * Escalation is forced off in the engine's suite and project modes (`suite/spawn.js` passes
 * `--no-escalation`), so a run with several repos starts one of these runs per repo instead.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  BaselineFailure,
  EngineGraph,
  Provider,
  SetupSpec,
} from '@graph-execution-cloud/contracts';
import { gitIdentityEnv } from '../git.js';
import { log } from '../log.js';
import { AsyncQueue } from './queue.js';
import { engineOutputReader, type EngineOutputEvent } from './engine-output.js';

export const ESCALATION_UNSUPPORTED =
  "The installed graph-execution package doesn't support escalation (KAN-106/107). Use ENGINE=fake or upgrade the engine.";

export class EscalationUnsupportedError extends Error {
  constructor() {
    super(ESCALATION_UNSUPPORTED);
    this.name = 'EscalationUnsupportedError';
  }
}

export interface GeRunOptions {
  workDir: string;
  tasksDir: string;
  specPath: string;
  provider: Provider;
  concurrency: number;
  model?: string;
  resume: boolean;
  merge: false;
  escalation: true;
  projectDir?: string;
  /** The engine's run id (its folder name); set it to find the run again on resume. */
  runId: string;
  /** The repo's setup and its baseline; `null` when the repo has none. */
  setup: RepoSetup | null;
  /** The repo's reviewers file (`{ reviewers: [...] }`), for a fresh start; ignored on resume. */
  reviewers?: unknown | null;
}

export interface RepoSetup {
  spec: SetupSpec;
  /** The tests that already failed on the untouched repo: a validation run passes when it fails nothing else. */
  baselineFailures: BaselineFailure[];
  /**
   * The environment the repo's checks run in (`spec.env`, the repo's secrets and `CI=true`, as in
   * setup and wrap-up), added to the engine's own so its validation gate runs them the same way.
   */
  env?: Record<string, string>;
}

/** The engine's config (`graph-execution.config.json` format) for a repo. */
export interface EngineConfig {
  setup: string[];
  validate: string[];
  validateAt: 'task';
}

/**
 * The engine config for a repo: its install commands as the worktrees' setup (one worktree at a
 * time, `setupLockCommand`), and its checks
 * (build, lint, test, in that order) as the validation gate, after each task and again on the
 * merged result, with the baseline of tests that already failed. Keys in a fixed order, so the
 * file's content is deterministic.
 */
export function buildEngineConfig(setup: RepoSetup | null): EngineConfig {
  if (!setup) return { setup: [], validate: [], validateAt: 'task' };
  const { spec, baselineFailures } = setup;
  // The engine's config is strict (no extra keys), so the baseline goes into the commands:
  // lint and test run through the gate, which passes when nothing outside the baseline fails.
  const gated = (command: string) =>
    baselineFailures.length === 0
      ? command
      : baselineGateCommand(command, baselineFailures);
  return {
    setup: spec.install.map((command) => setupLockCommand(command)),
    validate: [...spec.build, ...spec.lint.map(gated), ...spec.test.map(gated)],
    validateAt: 'task',
  };
}

/**
 * The lock every task worktree's setup takes, shared by every engine run in the sandbox: a slice
 * starts its tasks at once, and three `pnpm install`s at the same moment ran a 4 GiB sandbox out of
 * memory (exit 137). One at a time, the first fills the package store and the next mostly link.
 */
export const SETUP_LOCK_PATH = join(tmpdir(), 'gx-setup.lock');

/**
 * `command` run under the sandbox's setup lock: `flock -o` (the kernel frees the lock when the
 * command ends, even when it is killed, and `-o` keeps a background process the command leaves
 * from holding it). Where there is no `flock` (macOS in dev) the command runs as it is. The
 * command's exit code is the result either way.
 */
export function setupLockCommand(
  command: string,
  lockPath: string = SETUP_LOCK_PATH,
): string {
  const cmd = quote(command);
  return `command -v flock >/dev/null 2>&1 && exec flock -o ${quote(lockPath)} sh -c ${cmd}; exec sh -c ${cmd}`;
}

/** Where `baseline-gate` is, next to this package's compiled files (or its source in dev). */
function baselineGatePath(): string {
  const js = fileURLToPath(new URL('../baseline-gate.js', import.meta.url));
  return existsSync(js)
    ? js
    : fileURLToPath(new URL('../baseline-gate.ts', import.meta.url));
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** `command` run through the baseline gate with the baseline in `GX_BASELINE_FAILURES`. */
export function baselineGateCommand(
  command: string,
  baseline: BaselineFailure[],
): string {
  const names = Buffer.from(JSON.stringify(baseline.map((b) => b.name))).toString('base64');
  // The secrets that would enable each entry: a command-level entry covers only a failure that mentions one.
  const secrets = Buffer.from(
    JSON.stringify(Object.fromEntries(baseline.filter((b) => b.secrets.length > 0).map((b) => [b.name, b.secrets]))),
  ).toString('base64');
  const gate = baselineGatePath();
  const runner = gate.endsWith('.ts') ? 'npx tsx' : 'node';
  return `GX_BASELINE_FAILURES=${names} GX_BASELINE_SECRETS=${secrets} ${runner} ${quote(gate)} -- ${quote(command)}`;
}

/** The config file's text. */
export function engineConfigText(setup: RepoSetup | null): string {
  return `${JSON.stringify(buildEngineConfig(setup), null, 2)}\n`;
}

/** Where a repo's engine config goes: next to its clone, `<workdir>/repos/<owner>/<repo>.gx-engine.config.json`. */
export function engineConfigPath(repoDir: string): string {
  return join(dirname(repoDir), `${basename(repoDir)}.gx-engine.config.json`);
}

/** Where a repo's reviewers file goes: `<workdir>/repos/<owner>/<repo>.gx-reviewers.json`. */
export function reviewersPath(repoDir: string): string {
  return join(dirname(repoDir), `${basename(repoDir)}.gx-reviewers.json`);
}

/**
 * The engine's graph (`GraphData` from `graph-execution/graph`). Passed on without looking inside;
 * typed as the contract's loose shape so this file needs nothing more of the package.
 */
export type GeGraph = EngineGraph;

/** `readRunGraph` of `graph-execution/api`: the run folder's live graph. */
export type ReadRunGraph = (runDir: string) => Promise<GeGraph>;

/** Timestamp changes smaller than this don't count as a change of the graph. */
const TIME_SLACK_MS = 1000;
const TIME_KEYS = new Set(['startedAt', 'endedAt']);

/**
 * Whether two graphs are the same: a deep compare where a `startedAt`/`endedAt` that moved by
 * less than a second counts as unchanged (the engine rewrites them on each save).
 */
export function sameGraph(a: unknown, b: unknown): boolean {
  return same(a, b, null);
}

function same(a: unknown, b: unknown, key: string | null): boolean {
  if (Object.is(a, b)) return true;
  if (
    key !== null &&
    TIME_KEYS.has(key) &&
    typeof a === 'number' &&
    typeof b === 'number'
  ) {
    return Math.abs(a - b) < TIME_SLACK_MS;
  }
  if (
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    a === null ||
    b === null
  )
    return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((x, i) => same(x, bb[i], null));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao).filter((k) => ao[k] !== undefined);
  const bk = Object.keys(bo).filter((k) => bo[k] !== undefined);
  return (
    ak.length === bk.length && ak.every((k) => k in bo && same(ao[k], bo[k], k))
  );
}

/** Writes the config (except on resume, when the saved one is kept) and spawns the CLI. */
export async function startCliRun(
  cli: string,
  o: GeRunOptions & {
    runsDir?: string;
    runIdEnv?: string;
    pollMs?: number;
    readRunGraph?: ReadRunGraph;
  },
): Promise<GeRun> {
  const configPath = engineConfigPath(o.workDir);
  if (!o.resume) {
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, engineConfigText(o.setup));
    if (o.reviewers != null) {
      await writeFile(reviewersPath(o.workDir), `${JSON.stringify(o.reviewers, null, 2)}\n`);
    }
  }
  return new CliRun(cli, {
    ...o,
    configPath,
    runsDir: o.runsDir ?? '.graph-execution',
    runIdEnv: o.runIdEnv ?? 'GRAPH_EXECUTION_RUN_ID',
    pollMs: o.pollMs ?? 1000,
    readRunGraph: o.readRunGraph ?? null,
  });
}

/** The engine's task statuses (`taskStatusSchema`), plus `removed` when a resolution removed the task. */
export type GeTaskStatus =
  | 'pending'
  | 'running'
  | 'validating'
  | 'merging'
  | 'merged'
  | 'failed'
  | 'escalated'
  | 'removed';

export type GeRetryVerdict = 'likely_to_work' | 'unlikely_to_help' | 'unclear';

/** The headless CLI's line for a failed task's failure summary (run-retry PRD §7.3). */
export const FAILURE_LINE_RE =
  /^task (\S+) failed: (.+) \(retry: (likely_to_work|unlikely_to_help|unclear)\)\s*$/;

const ANSI_RE = /\x1b\[[0-9;]*m/g;

/** One CLI output line → its failure summary, or null when it isn't one. ANSI colors are ignored. */
export function parseFailureLine(
  line: string,
): Extract<GeEvent, { type: 'task_failure' }> | null {
  const m = FAILURE_LINE_RE.exec(line.replace(ANSI_RE, '').replace(/\r$/, ''));
  if (!m) return null;
  const cause = m[2]!.trim();
  if (!cause) return null;
  return {
    type: 'task_failure',
    taskId: m[1]!,
    cause,
    verdict: m[3] as GeRetryVerdict,
  };
}

/**
 * Splits a stream's chunks into whole lines (a partial line waits for the next chunk) and passes
 * each failure summary on. The same summary twice in a row for a task is passed on once.
 */
export function failureLineReader(
  onFailure: (e: Extract<GeEvent, { type: 'task_failure' }>) => void,
): { push(chunk: string): void; end(): void } {
  let partial = '';
  const last = new Map<string, string>();
  const line = (l: string) => {
    const e = parseFailureLine(l);
    if (!e) return;
    const key = `${e.verdict}\n${e.cause}`;
    if (last.get(e.taskId) === key) return;
    last.set(e.taskId, key);
    onFailure(e);
  };
  return {
    push(chunk) {
      const lines = (partial + chunk).split('\n');
      partial = lines.pop() ?? '';
      // A runaway line without a newline is no summary line: don't keep it growing.
      if (partial.length > 20_000) partial = '';
      for (const l of lines) line(l);
    },
    end() {
      if (partial) line(partial);
      partial = '';
    },
  };
}

export type GeEvent =
  | {
      type: 'task_state';
      taskId: string;
      status: GeTaskStatus;
      attempts?: number;
      baseSha?: string;
      mergeCommit?: string;
    }
  | { type: 'activity'; taskId: string; text: string | null }
  /** A failed task's AI failure summary, from the CLI's `task <id> failed: <cause> (retry: <verdict>)` line. */
  | {
      type: 'task_failure';
      taskId: string;
      cause: string;
      verdict: GeRetryVerdict;
    }
  /** The engine's graph, when it changed, and once more when the run ends. */
  | { type: 'engine_graph'; graph: GeGraph }
  /** An agent call's usage or a task merge, from the CLI's stdout (run metrics, `engine-output.ts`). */
  | { type: 'metric'; event: EngineOutputEvent }
  | {
      type: 'escalation';
      escalationId: string;
      taskId: string;
      source: 'agent' | 'validation' | 'tester' | 'review';
      /** The review findings behind it (`plan-T1`, …), from the `@tester`/`@review` steps. */
      findings?: string[];
      /** The test plan cases it is about (`T1`, …). */
      cases?: string[];
      /**
       * The engine's own count of `@review` escalations in this review (1 or 2), from the record's
       * `autoEscalation`. 2.0.8 refuses `continue` without `waive` when it is 2 or more
       * (`fix_budget_spent`); it survives a resume and restarts when the review starts over.
       */
      autoEscalation?: number;
      reason: string;
      evidence: string;
      questions: {
        id: string;
        question: string;
        context?: string;
        suggestedOptions?: string[];
      }[];
    }
  | {
      type: 'run_finished';
      status: string | null;
      exitCode: number | null;
      integrationBranch: string | null;
    };

export interface GeRun {
  /** Task states, activity, escalations, graphs, then `run_finished`. */
  events: AsyncIterable<GeEvent>;
  applyResolution(
    escalationId: string,
    resolution: GeResolution,
  ): Promise<void>;
  abort(): Promise<void>;
  /** The run folder's `state.json`. */
  state(): Promise<unknown>;
  /** The CLI's last output, for the log when it fails. */
  readonly lastOutput?: string;
  /** The run folder (`<workDir>/.graph-execution/<run-id>`), where the reviewers' reports are. */
  readonly runDir?: string;
}

export type GeResolution =
  | { type: 'continue'; guidance: string; waive?: string[] }
  | {
      type: 'change';
      guidance?: string;
      addTasks?: { id: string; content: string; dependencies: string[] }[];
      editTasks?: { id: string; content?: string; dependencies?: string[] }[];
      removeTaskIds?: string[];
    }
  | { type: 'abort' };

export interface GraphExecution {
  startRun(opts: GeRunOptions): Promise<GeRun>;
}

/** The engine's resolution JSON (`resolutionSchema`) for one escalation. */
export function toEngineResolution(
  escalationId: string,
  r: GeResolution,
): Record<string, unknown> {
  if (r.type === 'continue')
    return {
      escalationIds: [escalationId],
      action: 'continue',
      guidance: r.guidance || 'Continue as planned.',
      ...(r.waive?.length ? { waive: r.waive } : {}),
    };
  if (r.type === 'abort')
    return { escalationIds: [escalationId], action: 'abort' };
  return {
    escalationIds: [escalationId],
    action: 'change',
    ...(r.guidance ? { guidance: r.guidance } : {}),
    ...(r.addTasks?.length ? { addTasks: r.addTasks } : {}),
    ...(r.editTasks?.length ? { editTasks: r.editTasks } : {}),
    ...(r.removeTaskIds?.length ? { removeTasks: r.removeTaskIds } : {}),
  };
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

interface ApiModule {
  CLI_PATH?: unknown;
  RUNS_DIR?: unknown;
  RUN_ID_ENV?: unknown;
  applyResolution?: unknown;
  resolutionSchema?: unknown;
  loadEscalations?: unknown;
  readRunGraph?: unknown;
}

/** Loads the package and checks it has what a run with escalations needs. */
export async function loadGraphExecution(
  opts: { pollMs?: number } = {},
): Promise<GraphExecution> {
  let mod: ApiModule;
  try {
    // A variable specifier: an image may ship without the package.
    const specifier = 'graph-execution/api';
    mod = (await import(specifier)) as ApiModule;
  } catch {
    throw new EscalationUnsupportedError();
  }
  if (
    typeof mod.CLI_PATH !== 'string' ||
    typeof mod.applyResolution !== 'function' ||
    typeof mod.loadEscalations !== 'function' ||
    typeof mod.resolutionSchema !== 'object'
  ) {
    throw new EscalationUnsupportedError();
  }
  const cli = mod.CLI_PATH;
  const runsDir =
    typeof mod.RUNS_DIR === 'string' ? mod.RUNS_DIR : '.graph-execution';
  const runIdEnv =
    typeof mod.RUN_ID_ENV === 'string'
      ? mod.RUN_ID_ENV
      : 'GRAPH_EXECUTION_RUN_ID';
  // The graph is a view: an engine without `readRunGraph` still runs, just without it.
  const readRunGraph =
    typeof mod.readRunGraph === 'function'
      ? (mod.readRunGraph as ReadRunGraph)
      : undefined;
  return {
    startRun: (o) =>
      startCliRun(cli, {
        ...o,
        runsDir,
        runIdEnv,
        pollMs: opts.pollMs ?? 1000,
        ...(readRunGraph ? { readRunGraph } : {}),
      }),
  };
}

interface EngineState {
  status?: string;
  integrationBranch?: string;
  tasks?: Record<
    string,
    {
      status: GeTaskStatus;
      attempts?: number;
      baseSha?: string;
      mergeCommit?: string;
    }
  >;
}

class CliRun implements GeRun {
  readonly events = new AsyncQueue<GeEvent>();
  private readonly child: ChildProcess;
  readonly runDir: string;
  private readonly seenTasks = new Map<string, string>();
  private readonly seenEscalations = new Set<string>();
  private readonly timer: NodeJS.Timeout;
  private polling: Promise<void> = Promise.resolve();
  private exited = false;
  private output = '';
  /** The last graph pushed, to push only changes. */
  private lastGraph: GeGraph | null = null;
  private graphErrorLogged = false;

  constructor(
    private readonly cli: string,
    private readonly o: GeRunOptions & {
      configPath: string;
      runsDir: string;
      runIdEnv: string;
      pollMs: number;
      readRunGraph: ReadRunGraph | null;
    },
  ) {
    this.runDir = join(o.workDir, o.runsDir, o.runId);
    const args = o.resume
      ? // No `--config`: the engine keeps the config the run started with (and refuses a new one).
        [cli, '--resume', '--run', o.runId, '--no-merge']
      : [
          cli,
          o.tasksDir,
          '--spec',
          o.specPath,
          '--provider',
          o.provider,
          '--concurrency',
          String(Math.max(1, o.concurrency)),
          '--no-merge',
          '--escalation',
          ...(o.model ? ['--model', o.model] : []),
          '--config',
          o.configPath,
          ...(o.reviewers != null ? ['--reviewers', reviewersPath(o.workDir)] : []),
        ];
    this.child = spawn(process.execPath, args, {
      cwd: o.workDir,
      env: {
        ...process.env,
        ...(o.setup?.env ?? {}),
        ...gitIdentityEnv(),
        [o.runIdEnv]: o.runId,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const keep = (d: Buffer) => {
      this.output = (this.output + d.toString('utf8')).slice(-20_000);
    };
    // One line reader per stream, so a line split across chunks isn't mixed with the other stream.
    const readers = [this.child.stdout, this.child.stderr].map((stream) => {
      const reader = failureLineReader((e) => this.events.push(e));
      stream?.on('data', (d: Buffer) => {
        keep(d);
        reader.push(d.toString('utf8'));
      });
      return reader;
    });
    // The agents' usage and the task merges (run metrics): the engine logs them on stdout.
    const output = engineOutputReader((e) =>
      this.events.push({ type: 'metric', event: e }),
    );
    this.child.stdout?.on('data', (d: Buffer) => output.push(d.toString('utf8')));
    readers.push(output);
    this.child.on('error', (err) => {
      this.output += `\n${err.message}`;
    });
    this.child.on('close', (code) => {
      this.exited = true;
      for (const reader of readers) reader.end();
      clearInterval(this.timer);
      void this.poll().then(async () => {
        // One last read once the engine is gone, pushed whatever it holds.
        await this.pollGraph(true);
        const state = (await this.readState()) as EngineState | null;
        this.events.push({
          type: 'run_finished',
          status: state?.status ?? null,
          exitCode: code,
          integrationBranch: state?.integrationBranch ?? null,
        });
        this.events.end();
      });
    });
    this.timer = setInterval(() => void this.poll(), o.pollMs);
    this.timer.unref?.();
  }

  /** The CLI's last output lines, for error messages. */
  get lastOutput(): string {
    return this.output;
  }

  private poll(): Promise<void> {
    this.polling = this.polling.then(() => this.pollOnce()).catch(() => {});
    return this.polling;
  }

  private async pollOnce(): Promise<void> {
    const state = (await this.readState()) as EngineState | null;
    const tasks = state?.tasks ?? {};
    for (const [taskId, t] of Object.entries(tasks)) {
      if (this.seenTasks.get(taskId) === t.status) continue;
      this.seenTasks.set(taskId, t.status);
      this.events.push({
        type: 'task_state',
        taskId,
        status: t.status,
        ...(t.attempts !== undefined ? { attempts: t.attempts } : {}),
        ...(t.baseSha ? { baseSha: t.baseSha } : {}),
        ...(t.mergeCommit ? { mergeCommit: t.mergeCommit } : {}),
      });
    }
    if (state?.tasks) {
      for (const taskId of [...this.seenTasks.keys()]) {
        if (taskId in tasks || this.seenTasks.get(taskId) === 'removed')
          continue;
        this.seenTasks.set(taskId, 'removed');
        this.events.push({ type: 'task_state', taskId, status: 'removed' });
      }
    }
    await this.readEscalations();
    await this.pollGraph(false);
  }

  /**
   * Reads the engine's graph and pushes it when it changed (or always, with `force`, unless empty).
   * A read that fails is logged once per run and skipped: the graph is a view, never the run's business.
   */
  private async pollGraph(force: boolean): Promise<void> {
    const read = this.o.readRunGraph;
    if (!read) return;
    let graph: GeGraph;
    try {
      graph = await read(this.runDir);
    } catch (err) {
      if (!this.graphErrorLogged) {
        this.graphErrorLogged = true;
        log.warn('could not read the engine’s graph', {
          runId: this.o.runId,
          error: String(err),
        });
      }
      return;
    }
    // Nothing readable yet (or not a graph): nothing to show.
    if (
      !graph ||
      !Array.isArray(graph.nodes) ||
      !Array.isArray(graph.edges) ||
      graph.nodes.length === 0
    )
      return;
    if (!force && this.lastGraph && sameGraph(this.lastGraph, graph)) return;
    this.lastGraph = graph;
    this.events.push({ type: 'engine_graph', graph });
  }

  private async readEscalations(): Promise<void> {
    const dir = join(this.runDir, 'escalations');
    if (!existsSync(dir)) return;
    const files = (await readdir(dir)).filter((f) => /^E\d+\.json$/.test(f));
    files.sort((a, b) => Number(a.slice(1, -5)) - Number(b.slice(1, -5)));
    for (const f of files) {
      if (this.seenEscalations.has(f)) continue;
      let rec: {
        id: string;
        node: string;
        source: 'agent' | 'validation' | 'tester' | 'review';
        status: string;
        findings?: unknown;
        cases?: unknown;
        autoEscalation?: unknown;
        reason: string;
        evidence: string;
        questions?: {
          id: string;
          question: string;
          context?: string;
          suggestedOptions?: string[];
        }[];
      };
      try {
        rec = JSON.parse(await readFile(join(dir, f), 'utf8'));
      } catch {
        continue; // Being written; read it on the next poll.
      }
      this.seenEscalations.add(f);
      if (rec.status !== 'open') continue;
      this.events.push({
        type: 'escalation',
        escalationId: rec.id,
        taskId: rec.node,
        source: rec.source,
        ...(isStringArray(rec.findings) ? { findings: rec.findings } : {}),
        ...(isStringArray(rec.cases) ? { cases: rec.cases } : {}),
        ...(typeof rec.autoEscalation === 'number' &&
        Number.isFinite(rec.autoEscalation)
          ? { autoEscalation: rec.autoEscalation }
          : {}),
        reason: rec.reason,
        evidence: rec.evidence,
        questions: rec.questions ?? [],
      });
    }
  }

  async state(): Promise<unknown> {
    return this.readState();
  }

  private async readState(): Promise<unknown> {
    try {
      return JSON.parse(
        await readFile(join(this.runDir, 'state.json'), 'utf8'),
      );
    } catch {
      return null;
    }
  }

  async applyResolution(
    escalationId: string,
    resolution: GeResolution,
  ): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'gx-resolution-'));
    const file = join(dir, `${escalationId}.json`);
    try {
      await writeFile(
        file,
        JSON.stringify(toEngineResolution(escalationId, resolution)),
      );
      const { code, output } = await new Promise<{
        code: number | null;
        output: string;
      }>((resolve) => {
        let out = '';
        const p = spawn(
          process.execPath,
          [this.cli, 'resolve', '--run', this.o.runId, '--file', file],
          {
            cwd: this.o.workDir,
            env: { ...process.env, ...gitIdentityEnv() },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        p.stdout?.on('data', (d: Buffer) => (out += d.toString('utf8')));
        p.stderr?.on('data', (d: Buffer) => (out += d.toString('utf8')));
        p.on('error', (err) => resolve({ code: null, output: err.message }));
        p.on('close', (c) => resolve({ code: c, output: out }));
      });
      if (code !== 0)
        throw new Error(
          `graph-execution refused the resolution of ${escalationId} (exit ${code}): ${output.trim().slice(-2000)}`,
        );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    await this.poll();
  }

  async abort(): Promise<void> {
    if (this.exited) return;
    this.signal('SIGINT');
    const kill = setTimeout(() => this.signal('SIGKILL'), 30_000);
    kill.unref?.();
    this.child.once('close', () => clearTimeout(kill));
  }

  private signal(sig: NodeJS.Signals): void {
    if (this.exited) return;
    try {
      this.child.kill(sig);
    } catch {
      /* already gone */
    }
  }
}
