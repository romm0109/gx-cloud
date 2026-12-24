import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  SetupSpec,
  type BaselineFailure,
  type RunnerRepoConfig,
} from '@graph-execution-cloud/contracts';
import { redact } from '@graph-execution-cloud/shared';
import { resumePhase, savePeriodicCheckpoint } from '../checkpoint.js';
import type { RunnerContext } from '../context.js';
import { mergeBaseline, parseFailingTests } from '../baseline.js';
import { UserError } from '../errors.js';
import { log } from '../log.js';
import { repoDir } from '../repos.js';
import { sandboxTokens } from '../env.js';
import { progress, STAGE_TEXT } from '../progress.js';
import { provisionRuntimes } from '../toolchain/downloads.js';
import { prepareToolchain, toolchainEnvOf } from '../toolchain/index.js';

/**
 * Sets up each repo (PRD 7.6, R7): the repo's `.gx/setup.json`, then the saved setup, then the
 * setup agent. Commands always run install, build, lint, test. The tests run on the untouched repo
 * and the ones that fail become the repo's baseline.
 */

export type SetupSource = 'repo_file' | 'saved' | 'agent';
export type Stage = 'install' | 'build' | 'lint' | 'test';

/** Every command list runs in this order. */
export const STAGES: readonly Stage[] = ['install', 'build', 'lint', 'test'];

export const COMMAND_TIMEOUT_MS = 20 * 60_000;
const KEEP_LINES = 200;
/** Lines of a test command's output kept to tell which tests failed. */
const TEST_KEEP_LINES = 20_000;
/** Lines of the failing command's output in the user's error message (R7). */
const ERROR_LINES = 50;
const ERROR_CHARS = 1500;

export interface CommandResult {
  ok: boolean;
  /** The last 200 lines of stdout and stderr, redacted. */
  output: string;
}

export interface SetupFailed {
  stage: 'install' | 'build';
  command: string;
  output: string;
}

export interface ChecksResult {
  /** The first install or build command that failed on the untouched repo. */
  failed: SetupFailed | null;
  /** Lint and tests that already fail on the untouched repo. */
  baselineFailures: BaselineFailure[];
  /** Why not every test ran: `missing_secret:<NAMES>` or `no_tests`. */
  problem: string | null;
}

function lastLines(text: string, n: number): string {
  const lines = text.replace(/\s+$/, '').split('\n');
  return lines.slice(-n).join('\n');
}

/** Runs one setup command with `bash -lc` in the repo folder. */
export function runCommand(
  command: string,
  opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    secrets: string[];
    timeoutMs?: number;
    /** How many of the last lines of output to keep (default 200). */
    keepLines?: number;
  },
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const keepLines = opts.keepLines ?? KEEP_LINES;
    let output = '';
    const keep = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      // Trim now and then so a chatty command can't grow memory without bound.
      if (output.length > 10_000_000) output = lastLines(output, keepLines);
    };
    const child = spawn('bash', ['-lc', command], {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, opts.timeoutMs ?? COMMAND_TIMEOUT_MS);
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const done = (ok: boolean, extra = '') => {
      clearTimeout(timer);
      resolve({
        ok,
        output: redact(lastLines(output + extra, keepLines), opts.secrets),
      });
    };
    child.on('error', (err) => done(false, `\n${err.message}`));
    child.on('close', (code) => {
      if (timedOut)
        done(
          false,
          `\nTimed out after ${Math.round((opts.timeoutMs ?? COMMAND_TIMEOUT_MS) / 60_000)} minutes.`,
        );
      else done(code === 0);
    });
  });
}

/** The names of the failing tests of a failed test command: its test ids, or the command itself when the output can't be split. */
export function failingTests(command: string, output: string): string[] {
  const ids = parseFailingTests(output);
  return ids.length > 0 ? ids : [command];
}

/** The test secrets the spec names that the repo doesn't have. */
export function missingSecrets(
  repo: RunnerRepoConfig,
  spec: SetupSpec,
): string[] {
  return spec.secrets.filter((name) => !(name in repo.secrets));
}

/**
 * The environment a repo's commands run in: the repo's runtime versions (`toolchain`, from
 * `toolchainEnvOf`) first on PATH, then the spec's variables and the repo's secrets.
 */
export function commandEnv(
  repo: RunnerRepoConfig,
  spec: Pick<SetupSpec, 'env'>,
  toolchain: Record<string, string> = {},
): NodeJS.ProcessEnv {
  return { ...process.env, ...toolchain, ...spec.env, ...repo.secrets, CI: 'true' };
}

/**
 * Runs install, build, lint, then test on the untouched repo. Install or build failing stops at
 * once (`failed`). A failing lint, or failing tests, are recorded as the baseline; tests that need
 * a secret the repo doesn't have are skipped and recorded with the secret named.
 */
export async function runChecks(
  repo: RunnerRepoConfig,
  spec: SetupSpec,
  ctx: RunnerContext,
): Promise<ChecksResult> {
  const cwd = repoDir(ctx, repo.fullName);
  const env = commandEnv(repo, spec, toolchainEnvOf(ctx, repo));
  const secrets = [...ctx.secrets, ...sandboxTokens(ctx.env)];
  const baseline: BaselineFailure[] = [];
  let problem: string | null = null;

  for (const stage of STAGES) {
    const missing = stage === 'test' ? missingSecrets(repo, spec) : [];
    if (stage === 'test' && spec.test.length === 0) problem = 'no_tests';
    for (const command of spec[stage]) {
      if (missing.length > 0) {
        // Skipped without a question: it can't pass without the secret.
        baseline.push({ name: command, secrets: missing });
        problem = `missing_secret:${missing.join(',')}`;
        continue;
      }
      log.info('setup command', { repo: repo.fullName, stage, command });
      progress(ctx, `${STAGE_TEXT[stage]} in ${repo.fullName}`);
      const r = await runCommand(command, {
        cwd,
        env,
        secrets,
        ...(stage === 'test' ? { keepLines: TEST_KEEP_LINES } : {}),
      });
      if (r.ok) continue;
      if (stage === 'install' || stage === 'build')
        return {
          failed: { stage, command, output: r.output },
          baselineFailures: [],
          problem: `${stage}_failed:${command}`,
        };
      const names = stage === 'test' ? failingTests(command, r.output) : [command];
      for (const name of names) baseline.push({ name, secrets: [] });
    }
  }
  return {
    failed: null,
    baselineFailures: mergeBaseline(baseline),
    problem,
  };
}

/** The repo's `runtime` before its setup ran: its `.gx/setup.json`'s, else its saved setup's. */
export async function runtimeBeforeSetup(
  ctx: RunnerContext,
  repo: RunnerRepoConfig,
): Promise<Record<string, string>> {
  const fromFile = await readRepoFile(repoDir(ctx, repo.fullName), repo.fullName);
  return (fromFile ?? repo.savedSetup)?.runtime ?? {};
}

/** The repo's own `.gx/setup.json`, or null when it's missing or invalid (with a warning). */
export async function readRepoFile(
  dir: string,
  fullName: string,
): Promise<SetupSpec | null> {
  let raw: string;
  try {
    raw = await readFile(join(dir, '.gx', 'setup.json'), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = SetupSpec.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
    log.warn('.gx/setup.json isn’t a valid setup, ignoring it', {
      repo: fullName,
      issues: parsed.error.issues,
    });
  } catch (err) {
    log.warn('.gx/setup.json isn’t valid JSON, ignoring it', {
      repo: fullName,
      error: String(err),
    });
  }
  return null;
}

/**
 * The spec without `env` entries holding a secret value, so none is ever sent or saved. For a
 * text (the demo's manifest, `.gx/demo.md`), every secret value in it is hidden, as in transcripts.
 */
export function withoutSecretValues(
  spec: SetupSpec,
  secrets: string[],
): SetupSpec;
export function withoutSecretValues(text: string, secrets: string[]): string;
export function withoutSecretValues(
  spec: SetupSpec | string,
  secrets: string[],
): SetupSpec | string {
  if (typeof spec === 'string') return redact(spec, secrets);
  const values = new Set(secrets);
  return {
    ...spec,
    env: Object.fromEntries(
      Object.entries(spec.env).filter(([, v]) => !values.has(v)),
    ),
  };
}

/** The user's error: the failing command, its last 50 lines, and what to do (R7). */
function setupFailureMessage(fullName: string, failed: SetupFailed): string {
  const tail = `${failed.output.replace(/\s+$/, '').split('\n').slice(-ERROR_LINES).join('\n')}`;
  const head = `${fullName}: \`${failed.command}\` failed. Add \`.gx/setup.json\` with working commands.`;
  return `${head}\n${tail.slice(-ERROR_CHARS)}`.slice(0, 2000);
}

/** Restored from a checkpoint: runs again only when the checkpoint was saved during setup. */
export async function setupPhase(ctx: RunnerContext): Promise<void> {
  if (ctx.config.cancelRequested) return;
  const resume = resumePhase(ctx);
  if (resume && resume !== 'setting_up') return;
  ctx.state.phase = 'setting_up';
  // Every repo's runtime versions, before any repo's install command or the setup agent runs.
  await provisionRuntimes(ctx, (repo) => runtimeBeforeSetup(ctx, repo));
  for (const repo of [...ctx.config.repos]) {
    const dir = repoDir(ctx, repo.fullName);
    let spec: SetupSpec;
    let source: SetupSource;
    const fromFile = await readRepoFile(dir, repo.fullName);
    if (fromFile) [spec, source] = [fromFile, 'repo_file'];
    else if (repo.savedSetup) [spec, source] = [repo.savedSetup, 'saved'];
    else {
      progress(
        ctx,
        `Working out how to install, build and test ${repo.fullName}`,
      );
      [spec, source] = [await ctx.agents.setup.detect(dir), 'agent'];
    }
    log.info('setting up', { repo: repo.fullName, source });
    // The repo's Node, Python, Java and Ruby versions (its version files, else the defaults).
    await prepareToolchain(ctx, repo, spec);

    // A scripted setup (the fake agent) can fail its install without running anything.
    const checks = async (): Promise<ChecksResult> => {
      const r = await runChecks(repo, spec, ctx);
      const scripted = ctx.agents.setup.scriptedFailure?.();
      if (!scripted) return r;
      return {
        failed: { stage: 'install', ...scripted },
        baselineFailures: [],
        problem: `install_failed:${scripted.command}`,
      };
    };
    let result = await checks();
    // Install or build failed on the untouched repo: the setup agent gets one more try at
    // corrected commands. The repo's own `.gx/setup.json` is the user's word, so it isn't second-guessed.
    if (result.failed && source !== 'repo_file') {
      log.warn('install or build failed, asking the setup agent for corrected commands', {
        repo: repo.fullName,
        source,
        problem: result.problem,
      });
      progress(
        ctx,
        `Setting up ${repo.fullName} failed, working out the commands again`,
      );
      spec = await ctx.agents.setup.detect(dir, {
        spec,
        command: result.failed.command,
        output: result.failed.output,
      });
      source = 'agent';
      await prepareToolchain(ctx, repo, spec);
      result = await checks();
    }

    const sent = withoutSecretValues(spec, ctx.secrets);
    if (result.failed) {
      const cause = setupFailureMessage(repo.fullName, result.failed);
      ctx.api.emit({
        type: 'setup_result',
        runRepoId: repo.runRepoId,
        source,
        ok: false,
        spec: sent,
        problem: result.problem,
        baselineFailures: [],
      });
      ctx.api.emit({ type: 'error', kind: 'user', step: 'setup', cause });
      throw new UserError(cause, 'setup');
    }

    // A scripted setup (the fake agent) reports baseline failures without running anything.
    const scripted = (ctx.agents.setup.scriptedBaseline?.() ?? []).map(
      (name) => ({ name, secrets: [] as string[] }),
    );
    const baselineFailures = mergeBaseline([
      ...result.baselineFailures,
      ...scripted,
    ]);

    ctx.api.emit({
      type: 'setup_result',
      runRepoId: repo.runRepoId,
      source,
      ok: true,
      spec: sent,
      problem: result.problem,
      baselineFailures,
    });
    ctx.state.setups.set(repo.runRepoId, { spec, baselineFailures, source });
    log.info('set up', {
      repo: repo.fullName,
      source,
      baselineFailures: baselineFailures.length,
      problem: result.problem,
    });
    progress(
      ctx,
      baselineFailures.length === 0
        ? `${repo.fullName} is set up, every check passes`
        : `${repo.fullName} is set up, ${baselineFailures.length} ${baselineFailures.length === 1 ? 'test' : 'tests'} already failed before the run`,
    );
  }
  ctx.api.emit({ type: 'phase', phase: 'planning' });
  ctx.state.phase = 'planning';
  await savePeriodicCheckpoint(ctx);
}
