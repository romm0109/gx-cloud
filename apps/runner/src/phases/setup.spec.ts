import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  RunnerEvent,
  RunnerRepoConfig,
  SetupSpec,
} from '@graph-execution-cloud/contracts';
import { repoDir } from '../repos.js';
import {
  repoConfig,
  tempDir,
  testContext,
  writeFiles,
} from '../test/helpers.js';
import { runCommand, setupPhase } from './setup.js';

const spec = (s: Partial<SetupSpec>): SetupSpec => ({
  runtime: {},
  install: [],
  build: [],
  lint: [],
  test: [],
  env: {},
  secrets: [],
  ...s,
});

/** A package.json the fake agent turns into `npm run build` and `npm test`. */
const pkg = (scripts: Record<string, string>) =>
  JSON.stringify({ name: 'app', version: '1.0.0', scripts });

describe('setupPhase', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    t = tempDir();
  });
  afterEach(() => {
    t.cleanup();
    vi.restoreAllMocks();
  });

  async function run(
    repo: RunnerRepoConfig,
    files: Record<string, string>,
    scenario = null as {
      missingSecret?: string;
      setup?: { missingSecret?: string; fail?: { command: string; output: string } };
    } | null,
    more: Partial<Parameters<typeof testContext>[0]> = {},
  ) {
    const { ctx, events } = testContext({
      workdir: t.dir,
      repos: [repo],
      scenario: scenario ? { taskSeconds: 1, ...scenario } : null,
      ...more,
    });
    mkdirSync(repoDir(ctx, repo.fullName), { recursive: true });
    writeFiles(repoDir(ctx, repo.fullName), files);
    const error = await setupPhase(ctx).then(
      () => null,
      (e: Error) => e,
    );
    const results = events.filter(
      (e): e is Extract<RunnerEvent, { type: 'setup_result' }> =>
        e.type === 'setup_result',
    );
    return { ctx, events, error, results };
  }

  it('uses the repo’s .gx/setup.json first', async () => {
    const file = spec({ build: ['echo built > built.txt'], test: ['true'] });
    const r = await run(
      repoConfig({ savedSetup: spec({ build: ['false'] }) }),
      {
        '.gx/setup.json': JSON.stringify(file),
        'package.json': pkg({ test: 'exit 1' }),
      },
    );
    expect(r.error).toBeNull();
    expect(r.results).toEqual([
      {
        type: 'setup_result',
        runRepoId: expect.any(String),
        source: 'repo_file',
        ok: true,
        spec: file,
        problem: null,
        baselineFailures: [],
      },
    ]);
    expect(r.events.at(-2)).toEqual({ type: 'phase', phase: 'planning' });
    expect(r.events.at(-1)).toMatchObject({
      type: 'checkpoint_saved',
      phase: 'planning',
    });
    expect(r.ctx.state.setups.get(repoConfig().runRepoId)).toEqual({
      spec: file,
      baselineFailures: [],
      source: 'repo_file',
    });
  });

  it('falls through an invalid .gx/setup.json to the saved setup', async () => {
    const saved = spec({ test: ['true'] });
    const r = await run(repoConfig({ savedSetup: saved }), {
      '.gx/setup.json': '{"install": "not a list"}',
    });
    expect(r.results[0]).toMatchObject({
      source: 'saved',
      ok: true,
      spec: saved,
    });
  });

  it('uses the saved setup without a repo file', async () => {
    const saved = spec({ install: ['true'], test: ['test -n "$CI"'] });
    const r = await run(repoConfig({ savedSetup: saved }), {
      'package.json': pkg({ test: 'exit 1' }),
    });
    expect(r.results[0]).toMatchObject({
      source: 'saved',
      ok: true,
    });
  });

  it('runs the fake setup agent without either', async () => {
    const r = await run(repoConfig(), {
      'package.json': pkg({ build: 'node -e ""', test: 'node -e ""' }),
    });
    expect(r.results[0]).toMatchObject({
      source: 'agent',
      ok: true,
      spec: spec({ build: ['npm run build'], test: ['npm test'] }),
      problem: null,
    });
    expect(r.events.at(-2)).toEqual({ type: 'phase', phase: 'planning' });
    expect(r.events.at(-1)).toMatchObject({
      type: 'checkpoint_saved',
      phase: 'planning',
    });
  });

  it('asks the setup agent once more when the saved setup’s build fails', async () => {
    const r = await run(
      repoConfig({ savedSetup: spec({ build: ['exit 3'] }) }),
      { 'package.json': pkg({ test: 'node -e ""' }) },
    );
    expect(r.error).toBeNull();
    expect(r.results).toHaveLength(1);
    expect(r.results[0]).toMatchObject({
      source: 'agent',
      ok: true,
      spec: spec({ test: ['npm test'] }),
    });
  });

  it('hands the agent the failing command and its output on the second try', async () => {
    const detect = vi.fn(async (_dir: string, failed?: unknown) =>
      failed
        ? spec({ build: ['true'] })
        : spec({ install: ['echo nope >&2; exit 1'] }),
    );
    const { ctx, events } = testContext({
      workdir: t.dir,
      repos: [repoConfig()],
    });
    ctx.agents.setup = { detect };
    mkdirSync(repoDir(ctx, 'acme/api'), { recursive: true });
    await setupPhase(ctx);
    expect(detect).toHaveBeenCalledTimes(2);
    expect(detect.mock.calls[1]![1]).toMatchObject({
      command: 'echo nope >&2; exit 1',
      output: expect.stringContaining('nope'),
    });
    expect(events.find((e) => e.type === 'setup_result')).toMatchObject({
      source: 'agent',
      ok: true,
    });
  });

  it('ends with a user error when the corrected commands fail too', async () => {
    const detect = vi.fn(async () =>
      spec({ build: ['seq 1 80; echo no-such-thing >&2; exit 1'] }),
    );
    const { ctx, events } = testContext({
      workdir: t.dir,
      repos: [repoConfig()],
    });
    ctx.agents.setup = { detect };
    mkdirSync(repoDir(ctx, 'acme/api'), { recursive: true });
    const error = await setupPhase(ctx).then(
      () => null,
      (e: Error) => e,
    );
    expect(detect).toHaveBeenCalledTimes(2);
    expect(error).toMatchObject({ kind: 'user', step: 'setup' });
    const err = events.at(-1) as { type: string; kind: string; cause: string };
    expect(err).toMatchObject({ type: 'error', kind: 'user', step: 'setup' });
    expect(err.cause).toContain('seq 1 80');
    expect(err.cause).toContain('no-such-thing');
    expect(err.cause).toContain('Add `.gx/setup.json` with working commands');
    // The last 50 lines only.
    expect(err.cause).not.toContain('\n20\n');
    expect(err.cause).toContain('\n80\n');
    expect(events.some((e) => e.type === 'phase')).toBe(false);
  });

  it('runs install, build, lint, test in that order', async () => {
    const r = await run(repoConfig(), {
      '.gx/setup.json': JSON.stringify(
        spec({
          test: ['echo test >> order.txt'],
          lint: ['echo lint >> order.txt'],
          build: ['echo build >> order.txt'],
          install: ['echo install >> order.txt'],
        }),
      ),
    });
    expect(r.error).toBeNull();
    expect(
      readFileSync(join(repoDir(r.ctx, 'acme/api'), 'order.txt'), 'utf8'),
    ).toBe('install\nbuild\nlint\ntest\n');
  });

  describe('baseline failures', () => {
    it('records the failing test ids of the untouched repo and sends them', async () => {
      const printer =
        'echo "FAIL  src/auth.spec.ts > login"; echo " FAIL  src/b.spec.ts"; exit 1';
      const r = await run(repoConfig(), {
        '.gx/setup.json': JSON.stringify(
          spec({ build: ['true'], test: [printer] }),
        ),
      });
      expect(r.error).toBeNull();
      const baseline = [
        { name: 'src/auth.spec.ts > login', secrets: [] },
        { name: 'src/b.spec.ts', secrets: [] },
      ];
      expect(r.results[0]).toMatchObject({ ok: true, baselineFailures: baseline });
      expect(r.ctx.state.setups.get(repoConfig().runRepoId)).toMatchObject({
        baselineFailures: baseline,
      });
      expect(r.events.at(-2)).toEqual({ type: 'phase', phase: 'planning' });
    });

    it('records the whole command when the output can’t be split', async () => {
      const r = await run(repoConfig(), {
        '.gx/setup.json': JSON.stringify(spec({ test: ['exit 1'] })),
      });
      expect(r.results[0]).toMatchObject({
        ok: true,
        baselineFailures: [{ name: 'exit 1', secrets: [] }],
      });
    });

    it('takes the fake scenario’s baselineFailingTests', async () => {
      const r = await run(
        repoConfig(),
        { 'package.json': pkg({ test: 'node -e ""' }) },
        { baselineFailingTests: ['auth.spec'] } as never,
      );
      expect(r.results[0]).toMatchObject({
        ok: true,
        baselineFailures: [{ name: 'auth.spec', secrets: [] }],
      });
    });
  });

  describe('a missing test secret', () => {
    const files = {
      'package.json': pkg({ test: 'node -e "process.exit(0)"' }),
    };
    const scenario = { setup: { missingSecret: 'STRIPE_TEST_KEY' } };

    it('skips the tests without a question and names the secret in the baseline', async () => {
      const r = await run(repoConfig(), files, scenario);
      expect(r.error).toBeNull();
      expect(r.events.some((e) => e.type === 'question_opened')).toBe(false);
      expect(r.events.some((e) => e.type === 'idle')).toBe(false);
      expect(r.events.some((e) => e.type === 'decision_made')).toBe(false);
      expect(r.results).toEqual([
        expect.objectContaining({
          source: 'agent',
          ok: true,
          problem: 'missing_secret:STRIPE_TEST_KEY',
          baselineFailures: [{ name: 'npm test', secrets: ['STRIPE_TEST_KEY'] }],
          spec: expect.objectContaining({ secrets: ['STRIPE_TEST_KEY'] }),
        }),
      ]);
      expect(r.events.at(-2)).toEqual({ type: 'phase', phase: 'planning' });
    });

    it('also reads the older top-level missingSecret', async () => {
      const r = await run(repoConfig(), files, {
        missingSecret: 'STRIPE_TEST_KEY',
      });
      expect(r.results[0]).toMatchObject({
        problem: 'missing_secret:STRIPE_TEST_KEY',
      });
    });
  });

  it('runs tests with the repo’s secrets when they’re there', async () => {
    const r = await run(
      repoConfig({
        secrets: { STRIPE_TEST_KEY: 'sk_test_value_123' },
        savedSetup: spec({
          secrets: ['STRIPE_TEST_KEY'],
          test: ['test "$STRIPE_TEST_KEY" = sk_test_value_123'],
        }),
      }),
      {},
    );
    expect(r.results[0]).toMatchObject({ source: 'saved', ok: true });
  });

  it('never sends a secret value in the spec', async () => {
    const r = await run(
      repoConfig({
        secrets: { TOKEN: 'super-secret-value' },
        savedSetup: spec({
          env: { TOKEN: 'super-secret-value', MODE: 'test' },
          test: ['true'],
        }),
      }),
      {},
    );
    expect(r.results[0]).toMatchObject({ ok: true });
    expect(r.results[0]!.spec!.env).toEqual({ MODE: 'test' });
    expect(JSON.stringify(r.events)).not.toContain('super-secret-value');
  });

  it('ends with a user_code error when the build fails', async () => {
    const r = await run(repoConfig(), {
      '.gx/setup.json': JSON.stringify(
        spec({
          build: ['echo "cannot find module x"; echo $SECRET_X; exit 2'],
        }),
      ),
    });
    expect(r.error).toBeInstanceOf(Error);
    expect(r.results).toEqual([
      expect.objectContaining({ source: 'repo_file', ok: false }),
    ]);
    const last = r.events.at(-1);
    expect(last).toMatchObject({ type: 'error', kind: 'user' });
    expect((last as { cause: string }).cause).toMatch(
      /^acme\/api: `echo .*` failed\. Add `\.gx\/setup\.json` with working commands\.\ncannot find module x/,
    );
    expect(r.events.some((e) => e.type === 'phase')).toBe(false);
  });

  it('fails the install as the fake scenario’s setup.fail says, on both tries', async () => {
    const r = await run(
      repoConfig(),
      { 'package.json': pkg({ test: 'true' }) },
      { setup: { fail: { command: 'npm ci', output: 'npm ERR! Missing: left-pad@1.3.0' } } },
    );
    expect(r.error).toBeInstanceOf(Error);
    expect(r.results).toEqual([
      expect.objectContaining({ source: 'agent', ok: false, problem: 'install_failed:npm ci' }),
    ]);
    expect(r.events.at(-1)).toEqual({
      type: 'error',
      kind: 'user',
      step: 'setup',
      cause:
        'acme/api: `npm ci` failed. Add `.gx/setup.json` with working commands.\nnpm ERR! Missing: left-pad@1.3.0',
    });
  });

  it('skips setup when restoring', async () => {
    const { ctx, events } = testContext({
      workdir: t.dir,
      repos: [repoConfig()],
      restore: { checkpointUrl: 'http://x', mergedEngineTaskIds: [] },
    });
    await setupPhase(ctx);
    expect(events).toEqual([]);
  });
});

describe('runCommand', () => {
  it('keeps the last 200 lines, redacted, and stops at the timeout', async () => {
    const t = tempDir();
    try {
      const long = await runCommand(
        'for i in $(seq 1 500); do echo "line $i hidden-value"; done',
        {
          cwd: t.dir,
          env: process.env,
          secrets: ['hidden-value'],
        },
      );
      const lines = long.output.split('\n');
      expect(long.ok).toBe(true);
      expect(lines).toHaveLength(200);
      expect(lines[0]).toBe('line 301 ••••');
      const slow = await runCommand('sleep 5', {
        cwd: t.dir,
        env: process.env,
        secrets: [],
        timeoutMs: 200,
      });
      expect(slow.ok).toBe(false);
      expect(slow.output).toMatch(/Timed out/);
    } finally {
      t.cleanup();
    }
  });
});
