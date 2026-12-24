import { plainRun } from './slice-words.js';
import { AiGaveUpError } from '../ai-unavailable.js';
import { installAppKit } from '../agents/app-kit.js';
import { spawn as spawnProcess, type ChildProcess } from 'node:child_process';
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import {
  DemoManifest,
  type DemoApiExample,
  type DemoReason,
  type DemoResult,
  type DemoView,
  type RunnerRepoConfig,
} from '@graph-execution-cloud/contracts';
import {
  DEMO_FILE,
  DemoAgentError,
  type DemoInput,
  type TrackedSpawn,
} from '../agents/types.js';
import type { RunnerContext } from '../context.js';
import { git } from '../git.js';
import { log } from '../log.js';
import { progress } from '../progress.js';
import { repoDir } from '../repos.js';
import {
  createDemoMedia,
  FRAMES_DIR,
  type DemoMedia,
  type MediaOptions,
} from './demo-media.js';
import { sandboxTokens } from '../env.js';
import { withoutSecretValues } from './setup.js';
import { outcomeOf, setupOf } from './wrap-up.js';

/**
 * The demo step (run demo PRD, run redesign R13): in a demo sandbox (`demo-job.ts`), the demo
 * agent starts the app(s) in the work folder and records what the passed slice built. Then the
 * runner reverts every change in the repos, scrubs the manifest, checks the videos for secrets and
 * passes them through `DemoMedia`, and uploads the published manifest (`demo_manifest`). The whole
 * step is capped at the budget the server sent (the demo job's `budgetMs`), and never more than
 * `DEMO_TIMEOUT_MS`; at the cap every process started through the step's `spawn` is killed. It
 * never throws: any failure is a `skipped` result with its reason.
 */

/** The longest a demo step may take, whatever its budget. `GX_DEMO_TIMEOUT_MS` replaces the budget. */
export let DEMO_TIMEOUT_MS = 40 * 60_000;

/** For tests. */
export function setDemoTimeout(ms: number = 40 * 60_000): void {
  DEMO_TIMEOUT_MS = ms;
}

/** Header values never shown, in any case. */
const HIDDEN_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
]);
const HIDDEN = '***';

export interface DemoRepo {
  repo: RunnerRepoConfig;
  /** What the demo's changed files are counted from (a commit or a branch). */
  finalBaseSha: string;
  /** The repo's folder: the run's clone by default, a slice's worktree for a slice's demo. */
  dir?: string;
}

/**
 * A slice's demo on a sliced run (stacked-slices PRD §7.5): the slice it shows (only its own tasks
 * go to the agent), its own work folder, and a signal that ends it early (the run stopped). Its
 * objects are uploaded with the slice's `sliceSeq`; `.gx/demo.md` is reverted with the rest (the
 * slice branches are bundled after the demo, so nothing commits it).
 */
export interface SliceDemoOptions {
  slice: { seq: number; title: string; summary: string };
  workDir: string;
  signal?: AbortSignal;
}

const dirOf = (ctx: RunnerContext, r: DemoRepo) =>
  r.dir ?? repoDir(ctx, r.repo.fullName);

export interface DemoStepResult {
  /** Undefined when the run wasn't fully done (no demo). */
  result: DemoResult | undefined;
  /** The uploaded `.gx/demo.md` (`demo_file`) when it is new or differs from `HEAD`, else null, by `runRepoId`. */
  demoFiles: Map<string, string | null>;
}

class DemoTimeout extends Error {
  constructor(ms: number) {
    super(
      ms >= 60_000
        ? `Stopped after ${Math.round(ms / 60_000)} minutes.`
        : `Stopped after ${Math.round(ms / 1000)} seconds.`,
    );
    this.name = 'DemoTimeout';
  }
}

/**
 * Only a fully done run that wasn't stopped gets a demo. A soft stop alone doesn't prevent it:
 * when every task finished anyway, the feature is complete (PRD pr-before-demo).
 */
export function recordsDemo(ctx: RunnerContext): boolean {
  return outcomeOf(ctx).outcome === 'done' && !ctx.state.stopReason;
}

/** Every value to hide: the sandbox's tokens, and every repo's test secrets. */
export function secretsOf(ctx: RunnerContext): string[] {
  return [
    ...new Set([
      ...sandboxTokens(ctx.env),
      ...ctx.secrets,
      ...ctx.config.repos.flatMap((r) => Object.values(r.secrets)),
    ]),
  ];
}

/** The test secrets OCR looks for: at least 6 characters, lowercased, without whitespace. */
export function ocrSecretsOf(ctx: RunnerContext): string[] {
  const values = [
    ...ctx.secrets,
    ...ctx.config.repos.flatMap((r) => Object.values(r.secrets)),
  ];
  return [
    ...new Set(values.filter((v) => v.length >= 6).map(normalizeOcr)),
  ].filter(Boolean);
}

const normalizeOcr = (text: string) => text.toLowerCase().replace(/\s+/g, '');

/** Some video's frames show one of the secrets (case-insensitive, ignoring whitespace). */
async function videosShowSecret(
  videos: { file: string }[],
  secrets: string[],
  media: DemoMedia,
  opts: MediaOptions,
): Promise<boolean> {
  if (secrets.length === 0) return false;
  for (const v of videos) {
    const seen = normalizeOcr(await media.ocrText(v.file, opts));
    if (secrets.some((s) => seen.includes(s))) return true;
  }
  return false;
}

/** Processes started for the demo, each in its own process group. */
function processTracker() {
  const children = new Set<ChildProcess>();
  const spawn: TrackedSpawn = (command, args, opts = {}) => {
    const child = spawnProcess(command, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      detached: true,
    });
    // An error (a missing command) is the caller's to handle; without a listener it would crash the runner.
    child.on('error', () => {});
    children.add(child);
    child.once('exit', () => children.delete(child));
    return child;
  };
  /** Kills every process group still running with SIGKILL and waits (a few seconds at most) until they're gone. */
  const killAll = async (): Promise<void> => {
    const running = [...children].filter(
      (c) =>
        c.exitCode === null && c.signalCode === null && c.pid !== undefined,
    );
    await Promise.all(
      running.map(
        (child) =>
          new Promise<void>((done) => {
            const timer = setTimeout(done, 5_000);
            child.once('exit', () => {
              clearTimeout(timer);
              done();
            });
            try {
              process.kill(-child.pid!, 'SIGKILL');
            } catch {
              child.kill('SIGKILL');
            }
          }),
      ),
    );
  };
  return { spawn, killAll };
}

function parseNumstat(out: string): DemoInput['repos'][number]['changedFiles'] {
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [added = '0', deleted = '0', ...path] = line.split('\t');
      // Binary files show `-`.
      return {
        path: path.join('\t'),
        added: Number.parseInt(added, 10) || 0,
        deleted: Number.parseInt(deleted, 10) || 0,
      };
    });
}

/** A task's summary, or the start of its spec when the engine gave none . */
function summaryOf(task: { summary?: string | null; spec: string }): string {
  if (task.summary) return task.summary;
  const para = task.spec.trim().split(/\n\s*\n/)[0] ?? '';
  return para.length > 300 ? `${para.slice(0, 299)}…` : para;
}

async function demoInput(
  ctx: RunnerContext,
  repos: DemoRepo[],
  slice?: SliceDemoOptions['slice'],
): Promise<DemoInput> {
  const tasks = [...ctx.state.tasks.values()]
    .map((t, i) => ({
      seq: i + 1,
      title: t.title,
      summary: summaryOf(t),
      state: t.state,
      sliceSeq: t.sliceSeq,
    }))
    .filter(
      (t) => t.state !== 'dropped' && (!slice || t.sliceSeq === slice.seq),
    )
    .map(({ seq, title, summary }) => ({ seq, title, summary }));
  return {
    prd: ctx.config.prd,
    tasks,
    ...(slice ? { slice: { ...slice } } : {}),
    repos: await Promise.all(
      repos.map(async (r) => {
        const { repo, finalBaseSha } = r;
        const dir = dirOf(ctx, r);
        const setup = setupOf(ctx, repo);
        return {
          runRepoId: repo.runRepoId,
          fullName: repo.fullName,
          dir,
          changedFiles: parseNumstat(
            await git(['diff', '--numstat', `${finalBaseSha}..HEAD`], {
              cwd: dir,
            }),
          ),
          setup: setup ? withoutSecretValues(setup.spec, ctx.secrets) : null,
          secrets: { ...repo.secrets },
          allowedHosts: [...repo.allowedHosts],
        };
      }),
    ),
  };
}

interface RepoSnapshot {
  head: string;
  /** Untracked files from before the demo (build output of the checks, say): they stay. */
  untracked: Set<string>;
}

/** `git status` as `[XY, path]` pairs, every untracked file listed. */
async function statusOf(cwd: string): Promise<[string, string][]> {
  const out = await git(
    ['status', '--porcelain', '-z', '--untracked-files=all'],
    { cwd },
  );
  return out
    .split('\0')
    .filter(Boolean)
    .map((entry) => [entry.slice(0, 2), entry.slice(3)]);
}

async function snapshot(cwd: string): Promise<RepoSnapshot> {
  const head = (await git(['rev-parse', 'HEAD'], { cwd })).trim();
  const untracked = new Set(
    (await statusOf(cwd)).filter(([xy]) => xy === '??').map(([, path]) => path),
  );
  return { head, untracked };
}

/**
 * Reverts every change the demo agent made in the repo except `.gx/demo.md`: commits it made,
 * staged and unstaged changes (`git checkout`), and the files it added (`git clean`). Ignored
 * files (dependencies) and untracked files from before the demo stay.
 */
async function revertRepo(
  repo: RunnerRepoConfig,
  cwd: string,
  before: RepoSnapshot,
  keepDemoFile = true,
): Promise<void> {
  // Undoes the agent's commits and unstages everything; the files stay as they are for now.
  await git(['reset', '--quiet', '--mixed', before.head], { cwd });
  const status = (await statusOf(cwd)).filter(
    ([, path]) => !keepDemoFile || path !== DEMO_FILE,
  );
  const tracked = status.filter(([xy]) => xy !== '??').map(([, path]) => path);
  const added = status
    .filter(([xy, path]) => xy === '??' && !before.untracked.has(path))
    .map(([, path]) => path);
  if (tracked.length > 0)
    await git(
      keepDemoFile
        ? ['checkout', '--', '.', `:(exclude)${DEMO_FILE}`]
        : ['checkout', '--', '.'],
      { cwd },
    );
  if (added.length > 0)
    await git(['--literal-pathspecs', 'clean', '-fdq', '--', ...added], {
      cwd,
    });
  const files = [...tracked, ...added];
  if (files.length > 0)
    log.info('reverted the demo agent’s changes', {
      repo: repo.fullName,
      files,
    });
}

/** `.gx/demo.md` (scrubbed) is new or differs from `HEAD`. */
export async function demoFileDiffers(
  cwd: string,
  secrets: string[],
): Promise<{ changed: boolean; isNew: boolean; content: string | null }> {
  let content: string;
  try {
    content = withoutSecretValues(
      await readFile(join(cwd, DEMO_FILE), 'utf8'),
      secrets,
    );
  } catch {
    return { changed: false, isNew: false, content: null };
  }
  const committed = await git(['show', `HEAD:${DEMO_FILE}`], { cwd }).then(
    (out) => out,
    () => null,
  );
  return { changed: committed !== content, isNew: committed === null, content };
}

const scrubText = (text: string, secrets: string[]) =>
  withoutSecretValues(text, secrets);

function scrubHeaders(
  headers: Record<string, string>,
  secrets: string[],
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [
      scrubText(k, secrets),
      HIDDEN_HEADERS.has(k.toLowerCase()) ? HIDDEN : scrubText(v, secrets),
    ]),
  );
}

/** Every text field without a secret value, and the auth headers' values as `***`. */
export function scrubManifest(
  m: DemoManifest,
  secrets: string[],
): DemoManifest {
  const s = (t: string) => scrubText(t, secrets);
  const sn = (t: string | null) => (t === null ? null : s(t));
  return {
    plan: s(m.plan),
    videos: m.videos.map((v) => ({ title: s(v.title), file: v.file })),
    api: m.api.map((a): DemoApiExample => ({
      title: s(a.title),
      request: {
        method: s(a.request.method),
        url: s(a.request.url),
        headers: scrubHeaders(a.request.headers, secrets),
        body: sn(a.request.body),
      },
      response: {
        status: a.response.status,
        headers: scrubHeaders(a.response.headers, secrets),
        body: sn(a.response.body),
      },
    })),
    cli: m.cli.map((c) => ({
      title: s(c.title),
      command: s(c.command),
      output: s(c.output),
    })),
    mocked: m.mocked.map(s),
    problems: m.problems.map(s),
  };
}

/** The demo agent's ready-made tools (`agents/demo-kit/gx-demo.mjs`), copied into the work folder. */
export const DEMO_KIT_FILE = 'gx-demo.mjs';
const DEMO_KIT_SOURCE = new URL(
  `../agents/demo-kit/${DEMO_KIT_FILE}`,
  import.meta.url,
);

const skipped = (reason: DemoReason, detail: string | null): DemoResult => ({
  status: 'skipped',
  reason,
  detail,
  manifestKey: null,
});

/**
 * Records the demo of a fully done run (see the top of the file) within `budgetMs`. `repos` are
 * every repo with its base (the run's start base SHA). Returns no result, and touches nothing,
 * when the run isn't fully done.
 */
export async function demoStep(
  ctx: RunnerContext,
  repos: DemoRepo[],
  budgetMs: number = DEMO_TIMEOUT_MS,
  media: DemoMedia = createDemoMedia(ctx.env),
  sliceOpts?: SliceDemoOptions,
): Promise<DemoStepResult> {
  const demoFiles = new Map<string, string | null>(
    sliceOpts ? [] : repos.map(({ repo }) => [repo.runRepoId, null]),
  );
  // A slice's demo is started for a `passed` slice: the run's outcome doesn't matter.
  if (!sliceOpts && !recordsDemo(ctx)) return { result: undefined, demoFiles };
  const sliceSeq = sliceOpts?.slice.seq;
  const ofSlice =
    sliceOpts && !plainRun(ctx) ? ` of slice ${sliceOpts.slice.seq}` : '';

  const secrets = secretsOf(ctx);
  const capMs =
    ctx.env.GX_DEMO_TIMEOUT_MS ??
    Math.max(0, Math.min(budgetMs, DEMO_TIMEOUT_MS));
  const workDir = sliceOpts?.workDir ?? join(ctx.workdir, '.demo');
  const tracker = processTracker();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), capMs);
  // The run stopped (a hard stop or a cancel): the slice's demo ends as at its cap.
  let stoppedByRun = false;
  const onStop = () => {
    stoppedByRun = true;
    controller.abort();
  };
  if (sliceOpts?.signal?.aborted) onStop();
  else sliceOpts?.signal?.addEventListener('abort', onStop, { once: true });
  const timedOut = new Promise<never>((_, reject) => {
    if (controller.signal.aborted) return reject(new DemoTimeout(capMs));
    controller.signal.addEventListener(
      'abort',
      () => reject(new DemoTimeout(capMs)),
      { once: true },
    );
  });
  timedOut.catch(() => {});
  /** Fails with `DemoTimeout` at the cap. */
  const capped = <T>(p: Promise<T>): Promise<T> => {
    p.catch(() => {});
    return Promise.race([p, timedOut]);
  };
  const mediaOpts: MediaOptions = {
    workDir,
    signal: controller.signal,
    spawn: tracker.spawn,
  };
  const heads = new Map<string, RepoSnapshot>();

  let result: DemoResult;
  try {
    if (controller.signal.aborted) throw new DemoTimeout(capMs);
    progress(
      ctx,
      `Recording the demo${ofSlice} (up to ${Math.max(1, Math.round(capMs / 60_000))} minutes)`,
    );
    await rm(workDir, { recursive: true, force: true });
    await mkdir(workDir, { recursive: true });
    await copyFile(DEMO_KIT_SOURCE, join(workDir, DEMO_KIT_FILE));
    await installAppKit(workDir);
    for (const r of repos)
      heads.set(r.repo.runRepoId, await snapshot(dirOf(ctx, r)));
    const input = await demoInput(ctx, repos, sliceOpts?.slice);
    for (const { repo } of repos) progress(ctx, `Starting ${repo.fullName}`);

    let manifest: DemoManifest;
    try {
      const raw = await capped(
        ctx.agents.demoAgent.record(input, {
          workDir,
          signal: controller.signal,
          spawn: tracker.spawn,
          timeoutMs: capMs,
        }),
      );
      manifest = DemoManifest.parse(raw);
    } finally {
      // The app servers stop before the repos are reverted.
      await tracker.killAll();
      await revertAll(ctx, repos, heads, !sliceOpts);
    }

    const clean = scrubManifest(manifest, secrets);
    for (const v of clean.videos) progress(ctx, `Recording: ${v.title}`);
    const hasText = clean.api.length > 0 || clean.cli.length > 0;
    if (clean.videos.length === 0 && !hasText) {
      result = skipped(
        'nothing_to_show',
        clean.problems.length ? clean.problems.join('; ') : null,
      );
    } else {
      progress(ctx, 'Checking the demo for secrets');
      let raw = clean.videos.map((v) => ({
        title: v.title,
        file: isAbsolute(v.file) ? v.file : resolve(workDir, v.file),
      }));
      let reason: DemoReason | null = null;
      if (raw.length > 0) {
        let shown: boolean;
        try {
          shown = await capped(
            videosShowSecret(raw, ocrSecretsOf(ctx), media, mediaOpts),
          );
        } catch (err) {
          if (err instanceof DemoTimeout || controller.signal.aborted)
            throw err;
          // A video that can't be checked isn't shown.
          log.warn(
            'couldn’t check the demo videos for secrets: they are left out',
            { error: scrubText(String(err), secrets) },
          );
          shown = false;
          raw = [];
        }
        if (shown) {
          // Never the value itself.
          log.warn(
            'a demo video showed a test secret: the videos and the GIF are left out',
          );
          raw = [];
          reason = 'secret_in_video';
        }
      }
      const encoded = raw.length
        ? await capped(media.encode(raw, mediaOpts))
        : [];
      if (encoded.length === 0 && !hasText) {
        result = reason
          ? skipped(reason, 'The video showed a test secret.')
          : skipped('nothing_to_show', null);
      } else {
        progress(ctx, `Uploading the demo${ofSlice}`);
        const slicePart = sliceSeq === undefined ? {} : { sliceSeq };
        const videos: DemoView['videos'] = [];
        for (const [index, v] of encoded.entries()) {
          const { key } = await capped(
            ctx.api.upload(
              { kind: 'demo_video', index, ...slicePart },
              await readFile(v.file),
            ),
          );
          // One GIF per video; a failure or an oversized GIF leaves only this one out.
          let gifKey: string | null = null;
          try {
            const gifFile = await capped(media.gif(v.file, mediaOpts));
            if (gifFile)
              gifKey = (
                await capped(
                  ctx.api.upload(
                    {
                      kind: 'demo_gif',
                      ...(index > 0 ? { index } : {}),
                      ...slicePart,
                    },
                    await readFile(gifFile),
                  ),
                )
              ).key;
          } catch (err) {
            if (err instanceof DemoTimeout || controller.signal.aborted)
              throw err;
            log.warn('couldn’t make or upload a demo GIF', {
              video: index,
              error: scrubText(String(err), secrets),
            });
          }
          videos.push({ title: v.title, videoKey: key, gifKey });
        }
        // The run-level GIF is the first video's.
        const gifKey = videos[0]?.gifKey ?? null;
        const view: DemoView = {
          status: 'recorded',
          reason,
          detail: null,
          manifestKey: null,
          plan: clean.plan,
          videos,
          gifKey,
          api: clean.api,
          cli: clean.cli,
          mocked: clean.mocked,
          problems: clean.problems,
          budgetMs: capMs,
          demoFileSkipped: null,
        };
        const body = Buffer.from(
          withoutSecretValues(JSON.stringify(view), secrets),
        );
        const { key } = await capped(
          ctx.api.upload({ kind: 'demo_manifest', ...slicePart }, body),
        );
        result = { status: 'recorded', reason, detail: null, manifestKey: key };
      }
    }
  } catch (err) {
    // Gave up waiting for the AI provider: the runner stops for it (`runPhases`).
    if (err instanceof AiGaveUpError) throw err;
    if (stoppedByRun) result = skipped('timeout', 'The run stopped.');
    else if (err instanceof DemoTimeout || controller.signal.aborted)
      result = skipped(
        'timeout',
        scrubText(new DemoTimeout(capMs).message, secrets),
      );
    else if (err instanceof DemoAgentError)
      result = skipped(err.reason, scrubText(err.detail, secrets));
    else
      result = skipped(
        'agent_failed',
        scrubText(err instanceof Error ? err.message : String(err), secrets),
      );
  } finally {
    clearTimeout(timer);
    sliceOpts?.signal?.removeEventListener('abort', onStop);
    await tracker.killAll();
    await rm(join(workDir, FRAMES_DIR), { recursive: true, force: true }).catch(
      () => {},
    );
  }

  // `.gx/demo.md` isn't committed here. A slice's demo (a demo sandbox's) reverted it with the
  // rest: nothing publishes it.
  for (const r of sliceOpts ? [] : repos) {
    const repo = r.repo;
    const cwd = dirOf(ctx, r);
    try {
      const state = await demoFileDiffers(cwd, secrets);
      if (!state.changed || state.content === null) continue;
      const { key } = await ctx.api.upload(
        { kind: 'demo_file', runRepoId: repo.runRepoId },
        Buffer.from(state.content),
      );
      demoFiles.set(repo.runRepoId, key);
      log.info(
        state.isNew
          ? 'uploaded the new demo file'
          : 'uploaded the changed demo file',
        { repo: repo.fullName },
      );
    } catch (err) {
      log.warn('couldn’t upload the demo file', {
        repo: repo.fullName,
        error: scrubText(String(err), secrets),
      });
    }
  }
  const where = sliceSeq === undefined ? {} : { slice: sliceSeq };
  if (result.status === 'recorded')
    log.info('recorded the demo', {
      ...where,
      manifestKey: result.manifestKey,
    });
  else
    log.warn('no demo', {
      ...where,
      reason: result.reason,
      detail: result.detail,
    });
  return { result, demoFiles };
}

async function revertAll(
  ctx: RunnerContext,
  repos: DemoRepo[],
  heads: Map<string, RepoSnapshot>,
  keepDemoFile: boolean,
): Promise<void> {
  for (const r of repos) {
    const { repo } = r;
    const before = heads.get(repo.runRepoId);
    if (!before) continue;
    try {
      await revertRepo(repo, dirOf(ctx, r), before, keepDemoFile);
    } catch (err) {
      log.warn('couldn’t revert the demo agent’s changes', {
        repo: repo.fullName,
        error: String(err),
      });
    }
  }
}
