import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DemoView,
  type DemoManifest,
} from '@graph-execution-cloud/contracts';
import type { FakeDemo } from '../agents/scenario.js';
import { git } from '../git.js';
import { repoDir } from '../repos.js';
import {
  bareRepo,
  repoConfig,
  sh,
  startGitServer,
  tempDir,
  testContext,
  writeFiles,
} from '../test/helpers.js';
import { FakeMedia, type DemoMedia } from './demo-media.js';
import { clonePhase } from './clone.js';
import {
  DEMO_KIT_FILE,
  demoStep,
  scrubManifest,
  setDemoTimeout,
} from './demo.js';

const TOKEN = 'gxr_demo_test_token_42';
const SECRET = 'hunter2-demo-secret-value';

describe('demoStep', () => {
  let t: ReturnType<typeof tempDir>;
  let server: Awaited<ReturnType<typeof startGitServer>>;
  let stderr: ReturnType<typeof vi.spyOn>;
  const logged = (): string =>
    stderr.mock.calls.map((c: unknown[]) => String(c[0])).join('');

  beforeEach(async () => {
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    t = tempDir();
    server = await startGitServer(`${t.dir}/remote`, TOKEN);
  });
  afterEach(async () => {
    setDemoTimeout();
    await server.close();
    t.cleanup();
    vi.restoreAllMocks();
  });

  async function setUp(
    demo: FakeDemo | undefined,
    opts: { files?: Record<string, string> } = {},
  ) {
    const base = await bareRepo(
      `${t.dir}/remote`,
      'acme/api',
      opts.files ?? { 'src/app.ts': 'export const a = 1;\n' },
    );
    const repo = repoConfig({
      baseSha: base,
      headBranch: 'gx/run_test',
      secrets: { DEMO_PASSWORD: SECRET },
    });
    const r = testContext({
      workdir: `${t.dir}/work`,
      repos: [repo],
      gitUrl: server.url,
      token: TOKEN,
      scenario: { taskSeconds: 1, ...(demo ? { demo } : {}) },
    });
    await clonePhase(r.ctx);
    r.events.length = 0;
    r.progress.length = 0;
    const dir = repoDir(r.ctx, 'acme/api');
    writeFiles(dir, { 'src/feature.ts': 'export const f = 1;\n' });
    await sh(['add', '-A'], dir);
    await sh(['commit', '--quiet', '-m', 'Task 1'], dir);
    r.ctx.state.tasks.set('t1', {
      engineTaskId: 't1',
      runRepoId: repo.runRepoId,
      title: 'Add API keys',
      spec: 'Add an endpoint.',
      dependsOn: [],
      state: 'merged',
    });
    return { ...r, repo, base, dir, repos: [{ repo, finalBaseSha: base }] };
  }

  it('uploads the scrubbed manifest of a recorded demo', async () => {
    const s = await setUp({
      ui: true,
      mocked: ['Stripe: a stub server'],
      problems: [`The key list shows ${SECRET}`],
    });
    const { result, demoFiles } = await demoStep(s.ctx, s.repos);

    expect(result).toEqual({
      status: 'recorded',
      reason: null,
      detail: null,
      manifestKey: 'runs/test/demo_manifests/x',
    });
    expect(s.uploads.map((u) => u.input)).toEqual([
      { kind: 'demo_video', index: 0 },
      { kind: 'demo_gif' },
      { kind: 'demo_manifest' },
      { kind: 'demo_file', runRepoId: s.repo.runRepoId },
    ]);
    // The fake media copies the fake agent's bytes.
    expect(s.uploads[0]!.body).toBe('fake webm bytes');
    expect(s.uploads[1]!.body).toBe('fake webm bytes');
    const view = DemoView.parse(JSON.parse(s.uploads[2]!.body));
    expect(view).toMatchObject({
      status: 'recorded',
      reason: null,
      videos: [
        {
          title: 'Add an API key from Settings',
          videoKey: 'runs/test/demo_videos/x',
          gifKey: 'runs/test/demo_gifs/x',
        },
      ],
      gifKey: 'runs/test/demo_gifs/x',
      mocked: ['Stripe: a stub server'],
    });
    expect(view.api[0]!.request.headers).toMatchObject({
      Authorization: '***',
      cookie: '***',
      'content-type': 'application/json',
    });
    expect(view.api[0]!.response.headers['Set-Cookie']).toBe('***');
    expect(view.cli).toEqual([
      {
        title: 'Run the migration',
        command: 'npm run migrate',
        output: 'Applied 0002_api_keys\nDone in 0.4s',
      },
    ]);
    expect(view.api[0]!.request.body).not.toContain(SECRET);
    for (const u of s.uploads) expect(u.body).not.toContain(SECRET);
    expect(logged()).not.toContain(SECRET);
    expect(existsSync(join(s.ctx.workdir, '.demo/frames'))).toBe(false);
    // The demo agent's tools are ready in its work folder.
    expect(
      readFileSync(join(s.ctx.workdir, '.demo', DEMO_KIT_FILE), 'utf8'),
    ).toContain('gx-demo');
    expect(s.progress).toEqual([
      'Recording the demo (up to 40 minutes)',
      'Starting acme/api',
      'Recording: Add an API key from Settings',
      'Checking the demo for secrets',
      'Uploading the demo',
    ]);
    expect(demoFiles.get(s.repo.runRepoId)).toBe(
      `runs/test/demo_files/${s.repo.runRepoId}`,
    );
    expect(s.uploads[3]!.body).toContain('# How gx starts acme/api');
  });

  it('makes and uploads a GIF for every video', async () => {
    const s = await setUp({ ui: 3 });
    const { result } = await demoStep(s.ctx, s.repos);
    expect(result).toMatchObject({ status: 'recorded' });
    expect(s.uploads.map((u) => u.input)).toEqual([
      { kind: 'demo_video', index: 0 },
      { kind: 'demo_gif' },
      { kind: 'demo_video', index: 1 },
      { kind: 'demo_gif', index: 1 },
      { kind: 'demo_video', index: 2 },
      { kind: 'demo_gif', index: 2 },
      { kind: 'demo_manifest' },
      { kind: 'demo_file', runRepoId: s.repo.runRepoId },
    ]);
    const view = DemoView.parse(
      JSON.parse(s.uploads.find((u) => u.input.kind === 'demo_manifest')!.body),
    );
    expect(view.videos).toHaveLength(3);
    for (const v of view.videos) expect(v.gifKey).toEqual(expect.any(String));
    expect(view.gifKey).toBe(view.videos[0]!.gifKey);
  });

  it('leaves out only the GIF that is too big', async () => {
    const s = await setUp({ ui: 3 });
    const fake = new FakeMedia();
    const media: DemoMedia = {
      encode: (v, o) => fake.encode(v, o),
      ocrText: (v) => fake.ocrText(v),
      gif: (v, o) =>
        v.endsWith('video-1.mp4') ? Promise.resolve(null) : fake.gif(v, o),
    };
    await demoStep(s.ctx, s.repos, undefined, media);
    expect(s.uploads.filter((u) => u.input.kind === 'demo_gif')).toHaveLength(
      2,
    );
    const view = DemoView.parse(
      JSON.parse(s.uploads.find((u) => u.input.kind === 'demo_manifest')!.body),
    );
    expect(view.videos.map((v) => v.gifKey === null)).toEqual([
      false,
      true,
      false,
    ]);
    expect(view.gifKey).not.toBeNull();
  });

  it('caps the step at the budget it was given', async () => {
    const s = await setUp({ seconds: 60 });
    const started = Date.now();
    const { result } = await demoStep(s.ctx, s.repos, 300);
    expect(result).toMatchObject({ status: 'skipped', reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('gives the demo agent the whole budget as its own limit', async () => {
    const s = await setUp({ result: 'agent_failed' });
    let given: number | undefined;
    s.ctx.agents.demoAgent = {
      record: async (_input, opts) => {
        given = opts.timeoutMs;
        throw new Error('stop here');
      },
    };
    await demoStep(s.ctx, s.repos, 40 * 60_000);
    expect(given).toBe(40 * 60_000);
  });

  it('leaves out the videos and the GIF when a video shows a test secret', async () => {
    const s = await setUp({ result: 'secret_in_video' });
    const { result } = await demoStep(s.ctx, s.repos);

    expect(result).toEqual({
      status: 'recorded',
      reason: 'secret_in_video',
      detail: null,
      manifestKey: 'runs/test/demo_manifests/x',
    });
    expect(s.uploads.map((u) => u.input.kind)).toEqual([
      'demo_manifest',
      'demo_file',
    ]);
    const view = DemoView.parse(JSON.parse(s.uploads[0]!.body));
    expect(view).toMatchObject({
      status: 'recorded',
      reason: 'secret_in_video',
      videos: [],
      gifKey: null,
    });
    expect(view.api.map((a) => a.title)).toEqual(['Create an API key']);
    expect(view.cli.map((c) => c.title)).toEqual(['Run the migration']);
    for (const u of s.uploads) expect(u.body).not.toContain(SECRET);
    expect(logged()).not.toContain(SECRET);
    expect(logged()).toContain('showed a test secret');
    expect(s.progress).toContain('Checking the demo for secrets');
  });

  it('matches a secret in any case and across whitespace, and skips when no text example remains', async () => {
    const s = await setUp({
      result: 'secret_in_video',
      api: false,
      cli: false,
    });
    s.ctx.agents.demoAgent = {
      record: async (_input, opts) => {
        writeFileSync(join(opts.workDir, 'flow-1.webm'), 'fake webm bytes');
        writeFileSync(
          join(opts.workDir, 'flow-1.webm.ocr.txt'),
          `key: ${SECRET.toUpperCase().slice(0, 8)} \n ${SECRET.toUpperCase().slice(8)}\n`,
        );
        return {
          plan: 'p',
          videos: [{ title: 'f', file: 'flow-1.webm' }],
          api: [],
          cli: [],
          mocked: [],
          problems: [],
        };
      },
    };
    const { result } = await demoStep(s.ctx, s.repos);
    expect(result).toMatchObject({
      status: 'skipped',
      reason: 'secret_in_video',
      manifestKey: null,
    });
    expect(result!.detail ?? '').not.toContain(SECRET);
    expect(s.uploads).toEqual([]);
    expect(logged()).not.toContain(SECRET);
  });

  it('ignores secrets shorter than 6 characters', async () => {
    const s = await setUp({ ui: true });
    s.repo.secrets.SHORT = 'keys';
    s.ctx.config.repos[0]!.secrets.SHORT = 'keys';
    const { result } = await demoStep(s.ctx, s.repos);
    // The fake OCR text says "API keys".
    expect(result).toMatchObject({ status: 'recorded', reason: null });
    expect(s.uploads.map((u) => u.input.kind)).toEqual([
      'demo_video',
      'demo_gif',
      'demo_manifest',
      'demo_file',
    ]);
  });

  it('records nothing for a run that isn’t fully done', async () => {
    const s = await setUp({});
    s.ctx.state.stopReason = 'compute_limit';
    s.ctx.state.stopped = true;
    const { result, demoFiles } = await demoStep(s.ctx, s.repos);
    expect(result).toBeUndefined();
    expect(demoFiles.get(s.repo.runRepoId)).toBeNull();
    expect(s.uploads).toEqual([]);
    expect(existsSync(join(s.dir, '.gx/demo.md'))).toBe(false);
  });

  it.each([
    [
      'app_not_started',
      { result: 'app_not_started' },
      '`npm run dev` exited: port 3000 in use',
    ],
    [
      'agent_failed',
      { result: 'agent_failed' },
      'The demo agent stopped without a manifest.',
    ],
    [
      'nothing_to_show',
      { result: 'nothing_to_show' },
      'The change has no UI, API or command to show.',
    ],
    [
      'nothing_to_show',
      undefined,
      'The change has no UI, API or command to show.',
    ],
    ['nothing_to_show', { api: false, cli: false }, null],
  ] as const)('skips with %s (%j)', async (reason, demo, detail) => {
    const s = await setUp(demo as FakeDemo | undefined);
    const { result } = await demoStep(s.ctx, s.repos);
    expect(result).toEqual({
      status: 'skipped',
      reason,
      detail,
      manifestKey: null,
    });
    // Only the agent's `.gx/demo.md` notes, which are kept even without a demo.
    expect(s.uploads.every((u) => u.input.kind === 'demo_file')).toBe(true);
  });

  it('scrubs a secret in the detail', async () => {
    const s = await setUp({ result: 'agent_failed' });
    s.ctx.agents.demoAgent = {
      record: async () => {
        throw new Error(`login with ${SECRET} failed`);
      },
    };
    const { result } = await demoStep(s.ctx, s.repos);
    expect(result).toMatchObject({ status: 'skipped', reason: 'agent_failed' });
    expect(result!.detail).toContain('login with');
    expect(result!.detail).not.toContain(SECRET);
    expect(logged()).not.toContain(SECRET);
  });

  it('kills every process the agent started at the cap', async () => {
    setDemoTimeout(500);
    const s = await setUp({ result: 'timeout' });
    const started = Date.now();
    const { result } = await demoStep(s.ctx, s.repos);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result).toMatchObject({
      status: 'skipped',
      reason: 'timeout',
      manifestKey: null,
    });
    const pid = Number(
      readFileSync(join(s.ctx.workdir, '.demo/sleep.pid'), 'utf8'),
    );
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(s.uploads.filter((u) => u.input.kind !== 'demo_file')).toEqual([]);
  });

  it('waits the scenario’s seconds before replying', async () => {
    const s = await setUp({ seconds: 0.4 });
    const started = Date.now();
    expect((await demoStep(s.ctx, s.repos)).result).toMatchObject({
      status: 'recorded',
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
  });

  it('stops waiting the scenario’s seconds at the cap', async () => {
    setDemoTimeout(300);
    const s = await setUp({ seconds: 60 });
    const started = Date.now();
    expect((await demoStep(s.ctx, s.repos)).result).toMatchObject({
      status: 'skipped',
      reason: 'timeout',
    });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('reverts the agent’s changes to the app, keeping .gx/demo.md', async () => {
    const s = await setUp({ editAppFile: true });
    // A staged change and a commit are undone too.
    s.ctx.agents.demoAgent = {
      record: async (input, opts) => {
        const manifest = await new (
          await import('../agents/fake-demo-agent.js')
        ).FakeDemoAgent(s.ctx.scenario).record(input, opts);
        writeFileSync(join(s.dir, 'src/committed.ts'), 'x\n');
        await sh(['add', 'src/committed.ts'], s.dir);
        await sh(['commit', '--quiet', '-m', 'demo agent commit'], s.dir);
        writeFileSync(join(s.dir, 'src/staged.ts'), 'x\n');
        await sh(['add', 'src/staged.ts'], s.dir);
        return manifest;
      },
    };
    const head = (await git(['rev-parse', 'HEAD'], { cwd: s.dir })).trim();
    await demoStep(s.ctx, s.repos);

    expect((await git(['rev-parse', 'HEAD'], { cwd: s.dir })).trim()).toBe(
      head,
    );
    expect(
      (await git(['status', '--porcelain', '-uall'], { cwd: s.dir })).trim(),
    ).toBe('?? .gx/demo.md');
    expect(readFileSync(join(s.dir, 'src/app.ts'), 'utf8')).toBe(
      'export const a = 1;\n',
    );
    expect(logged()).toContain('reverted the demo agent’s changes');
    const line = logged()
      .split('\n')
      .find((l) => l.includes('reverted the demo agent’s changes'))!;
    expect(JSON.parse(line).files).toEqual(
      expect.arrayContaining([
        'src/app.ts',
        'demo-scratch.txt',
        'src/committed.ts',
        'src/staged.ts',
      ]),
    );
  });

  it('uploads nothing for a .gx/demo.md the agent left unchanged', async () => {
    const s = await setUp(
      {},
      {
        files: {
          'src/app.ts': 'export const a = 1;\n',
          '.gx/demo.md': '# Notes\n',
        },
      },
    );
    const { result, demoFiles } = await demoStep(s.ctx, s.repos);
    expect(result).toMatchObject({ status: 'recorded' });
    expect(demoFiles.get(s.repo.runRepoId)).toBeNull();
    expect(s.uploads.some((u) => u.input.kind === 'demo_file')).toBe(false);
  });

  it('uploads a .gx/demo.md the agent changed, without secret values', async () => {
    const s = await setUp(
      { demoFile: 'keep' },
      {
        files: {
          'src/app.ts': 'export const a = 1;\n',
          '.gx/demo.md': '# Old notes\n',
        },
      },
    );
    s.ctx.agents.demoAgent = {
      record: async (input) => {
        writeFileSync(
          join(input.repos[0]!.dir, '.gx/demo.md'),
          `# New notes\nPassword: ${SECRET}\n`,
        );
        return {
          plan: 'p',
          videos: [],
          api: [],
          cli: [{ title: 'c', command: 'ls', output: '' }],
          mocked: [],
          problems: [],
        };
      },
    };
    const { demoFiles } = await demoStep(s.ctx, s.repos);
    expect(demoFiles.get(s.repo.runRepoId)).not.toBeNull();
    const file = s.uploads.find((u) => u.input.kind === 'demo_file')!;
    expect(file.body).toContain('# New notes');
    expect(file.body).not.toContain(SECRET);
  });
});

describe('scrubManifest', () => {
  it('hides the auth headers in any case and every secret value', () => {
    const m: DemoManifest = {
      plan: `plan ${SECRET}`,
      videos: [{ title: `t ${SECRET}`, file: 'flow-1.webm' }],
      api: [
        {
          title: 'a',
          request: {
            method: 'GET',
            url: `http://x/?k=${SECRET}`,
            headers: {
              AUTHORIZATION: 'Bearer x',
              'X-Api-Key': 'k',
              accept: SECRET,
            },
            body: null,
          },
          response: {
            status: 200,
            headers: { 'set-cookie': 's=1' },
            body: SECRET,
          },
        },
      ],
      cli: [{ title: 'c', command: `echo ${SECRET}`, output: SECRET }],
      mocked: [SECRET],
      problems: [SECRET],
    };
    const clean = scrubManifest(m, [SECRET]);
    expect(JSON.stringify(clean)).not.toContain(SECRET);
    expect(clean.api[0]!.request.headers).toMatchObject({
      AUTHORIZATION: '***',
      'X-Api-Key': '***',
    });
    expect(clean.api[0]!.request.headers.accept).not.toBe('***');
    expect(clean.api[0]!.response.headers['set-cookie']).toBe('***');
    expect(clean.api[0]!.request.body).toBeNull();
  });
});
