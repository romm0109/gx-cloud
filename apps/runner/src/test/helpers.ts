import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import type {
  RunnerCommand,
  RunnerConfig,
  RunnerEvent,
  RunnerRepoConfig,
  UploadRequest,
} from '@graph-execution-cloud/contracts';
import { createAgents } from '../agents/index.js';
import type { FakeScenario } from '../agents/scenario.js';
import type { RunnerApi } from '../api.js';
import { handleCommand } from '../commands/index.js';
import { secretValues, type RunnerContext } from '../context.js';
import type { RunnerEnv } from '../env.js';

/** Test helpers for the runner (not part of the build). */

const exec = promisify(execFile);
const ISOLATED = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

export async function sh(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await exec(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@test.dev',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, env: { ...process.env, ...ISOLATED } },
  );
  return stdout.trim();
}

export function tempDir(prefix = 'gx-runner-'): {
  dir: string;
  cleanup(): void;
} {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/** Creates `<root>/<fullName>.git` with one commit of `files` on `main`. Returns the commit's sha. */
export async function bareRepo(
  root: string,
  fullName: string,
  files: Record<string, string>,
): Promise<string> {
  const bare = join(root, `${fullName}.git`);
  mkdirSync(dirname(bare), { recursive: true });
  await sh(['init', '--quiet', '--bare', '-b', 'main', bare]);
  const work = mkdtempSync(join(tmpdir(), 'gx-runner-work-'));
  try {
    await sh(['init', '--quiet', '-b', 'main', work]);
    writeFiles(work, files);
    await sh(['add', '-A'], work);
    await sh(['commit', '--quiet', '-m', 'Initial commit'], work);
    await sh(['push', '--quiet', bare, 'HEAD:refs/heads/main'], work);
    return await sh(['rev-parse', 'HEAD'], work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * A minimal git smart-HTTP server over `git http-backend` serving `<root>/<owner>/<repo>.git`.
 * It answers 401 unless the request has `Authorization: Bearer <token>`.
 */
export async function startGitServer(
  root: string,
  token: string,
): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'www-authenticate': 'Bearer' });
      return void res.end('no token');
    }
    const url = new URL(req.url ?? '/', 'http://git');
    const child = spawn('git', ['http-backend'], {
      env: {
        ...process.env,
        ...ISOLATED,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method ?? 'GET',
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        ...(req.headers['git-protocol']
          ? { GIT_PROTOCOL: String(req.headers['git-protocol']) }
          : {}),
      },
    });
    req.pipe(child.stdin);
    let buf = Buffer.alloc(0);
    let headersDone = false;
    child.stdout.on('data', (chunk: Buffer) => {
      if (headersDone) return void res.write(chunk);
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      headersDone = true;
      let status = 200;
      for (const line of buf.subarray(0, end).toString().split('\r\n')) {
        const i = line.indexOf(':');
        const [k, v] = [line.slice(0, i).trim(), line.slice(i + 1).trim()];
        if (k.toLowerCase() === 'status') status = Number.parseInt(v, 10);
        else res.setHeader(k, v);
      }
      res.writeHead(status);
      res.write(buf.subarray(end + 4));
    });
    child.on('close', () => res.end());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

export function repoConfig(
  overrides: Partial<RunnerRepoConfig> = {},
): RunnerRepoConfig {
  return {
    runRepoId: '0190a3b4-0000-7000-8000-000000000001',
    fullName: 'acme/api',
    baseBranch: 'main',
    baseSha: 'a'.repeat(40),
    headBranch: 'gx/run_test',
    savedSetup: null,
    baselineFailures: [],
    setupSource: null,
    secrets: {},
    allowedHosts: [],
    reviewers: null,
    ...overrides,
  };
}

export type QuestionOpened = Extract<RunnerEvent, { type: 'question_opened' }>;

/** An `answers` command answering one question. */
export function answersCommand(
  questionId: string,
  answer: { optionId?: string; text?: string; expired?: boolean },
): RunnerCommand {
  return {
    id: `cmd-${questionId}`,
    type: 'answers',
    payload: {
      answers: [
        {
          questionId,
          optionId: answer.optionId ?? null,
          text: answer.text ?? null,
          expired: answer.expired ?? false,
        },
      ],
    },
  };
}

/** An `approval` command. */
export function approvalCommand(
  questionId: string,
  approved: boolean,
  feedback: string | null = null,
): RunnerCommand {
  return {
    id: `cmd-${questionId}`,
    type: 'approval',
    payload: { questionId, approved, feedback, expired: false },
  };
}

/**
 * A context with a fake `RunnerApi` that records emitted events. With `respond`, each
 * `question_opened` gets the command it returns, handled as the command loop would
 * (`acked` lists the acknowledged ids). `config` answers `api.config()`.
 */
export function testContext(opts: {
  workdir: string;
  repos: RunnerRepoConfig[];
  gitUrl?: string;
  token?: string;
  scenario?: FakeScenario | null;
  restore?: RunnerConfig['restore'];
  prd?: string;
  agentsAtOnce?: number;
  autonomy?: RunnerConfig['autonomy'];
  taskApproval?: boolean;
  /** Default `true`. */
  slicePrs?: boolean;
  /** Default `'smaller'`. */
  prSize?: RunnerConfig['prSize'];
  respond?: (q: QuestionOpened, events: RunnerEvent[]) => RunnerCommand | null;
  config?: () => RunnerConfig;
}): {
  ctx: RunnerContext;
  /** Every emitted event except `progress`. */
  events: RunnerEvent[];
  /** The Activity feed's lines (`progress` events), kept apart so event lists stay readable. */
  progress: string[];
  acked: string[];
  uploads: { input: UploadRequest; body: string }[];
} {
  const events: RunnerEvent[] = [];
  const progress: string[] = [];
  const acked: string[] = [];
  const uploads: { input: UploadRequest; body: string }[] = [];
  let ctx: RunnerContext;
  const api = {
    emit: (e: RunnerEvent) => {
      if (e.type === 'progress') {
        progress.push(e.message);
        return;
      }
      events.push(e);
      const cmd =
        e.type === 'question_opened' && opts.respond
          ? opts.respond(e, events)
          : null;
      if (cmd) setTimeout(() => void handleCommand(ctx, cmd), 0);
    },
    flush: async () => {},
    upload: async (input: UploadRequest, body: Buffer | Readable) => {
      const buf = Buffer.isBuffer(body) ? body : await readAll(body);
      uploads.push({ input, body: buf.toString('utf8') });
      return {
        key: `runs/test/${input.kind}s/${input.engineTaskId ?? input.runRepoId ?? 'x'}`,
      };
    },
    ack: async (id: string) => {
      acked.push(id);
    },
    openDownloads: async () => true,
    closeDownloads: async () => {},
    config: async () => {
      if (!opts.config) throw new Error('no config in this test');
      return opts.config();
    },
  } as unknown as RunnerApi;
  const env = {
    GX_RUN_ID: 'run_test',
    GX_GENERATION: 1,
    GX_RUN_TOKEN: opts.token ?? 'gxr_test_token_0123456789',
    GX_API_URL: 'http://api.test',
    GX_WORKDIR: opts.workdir,
    GX_GIT_URL: opts.gitUrl ?? 'http://git.test',
    ENGINE: 'fake',
    // Where a fake Claude sign-in saves its login: never the real home of whoever runs the tests.
    GX_AGENT_HOME: join(opts.workdir, '.agent-home'),
  } as RunnerEnv;
  const config = {
    runId: 'run_test',
    generation: 1,
    title: 'Test',
    prd: opts.prd ?? '# Test',
    prdPath: null,
    accessMode: 'api_key',
    autonomy: opts.autonomy ?? 'ask',
    taskApproval: opts.taskApproval ?? false,
    slicePrs: opts.slicePrs ?? true,
    prSize: opts.prSize ?? 'smaller',
    provider: 'claude',
    strongModel: 'claude-opus-5-5',
    lightModel: 'claude-sonnet-5-5',
    limits: {
      agentsAtOnce: opts.agentsAtOnce ?? 1,
      answerWindowMs: 0,
    },
    repos: opts.repos,
    restore: opts.restore ?? null,
    gateway: {
      anthropicBaseUrl: null,
      openaiBaseUrl: null,
      gitBaseUrl: env.GX_GIT_URL,
      proxyUrl: 'http://proxy.test',
    },
  } as RunnerConfig;
  const scenario = opts.scenario ?? null;
  ctx = {
    env,
    config,
    api,
    workdir: opts.workdir,
    secrets: secretValues(config),
    scenario,
    agents: createAgents(env, scenario),
    state: {
      tasks: new Map(),
      notDone: [],
      setups: new Map(),
      escalationQuestions: new Map(),
    },
  };
  return { ctx, events, progress, acked, uploads };
}

/** Reads a stream to the end (a test's uploaded body). */
export async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

/**
 * Makes the context's tasks one slice holding every task, as the planner plans a run it doesn't
 * split (every run is sliced, run redesign R8). Call it after setting the tasks.
 */
export function oneSlice(ctx: RunnerContext): void {
  ctx.state.slices = [
    {
      seq: 1,
      title: 'Everything',
      summary: 'Everything the PRD asks for.',
      parentSeq: null,
      repos: ctx.config.repos.map((r) => r.runRepoId),
    },
  ];
  for (const t of ctx.state.tasks.values()) t.sliceSeq = 1;
  for (const c of ctx.state.testCases ?? []) c.slice = 1;
}
