import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  githubConnections,
  repos,
  runRepos,
  runs,
  sandboxes,
  sliceRepos,
  slices,
  tasks,
  users,
} from '@graph-execution-cloud/db';
import type { SliceState, TaskState } from '@graph-execution-cloud/db';
import type { RunStatus } from '@graph-execution-cloud/contracts';
import { and, eq, isNull } from 'drizzle-orm';
import { headBranchFor } from '../src/modules/runs/service.js';
import { sliceBranchFor } from '../src/modules/runs/tasks.js';
import { PLAN_LIMITS } from '../src/modules/usage/limits.js';
import type { TestDeps } from './helpers.js';
import { seedGrant } from './usage.js';

/**
 * A run on one repo (`acme-sliced-<n>/api`) with its slices, their tasks and each slice's code on
 * its own branch in a work clone (`gx/<run>-s<seq>`, a child's on its parent's), for the slice
 * publishing specs (run redesign R8). `sliceBundle(seq)` stores the slice's bundle as `slice_ready`
 * (or `slice_finished` for a failed slice) would, with `publish_state = 'pending'`.
 */

const exec = promisify(execFile);
/** The environment without inherited `GIT_AUTHOR_*` and `GIT_COMMITTER_*`, which would beat `user.*` (a shell running as gx Cloud). */
const GIT_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/^GIT_(AUTHOR|COMMITTER)_/.test(k)),
);

export async function git(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await exec(
    'git',
    [
      '-c',
      'user.name=Agent',
      '-c',
      'user.email=agent@test.dev',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    {
      cwd,
      env: { ...GIT_ENV, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  return stdout;
}

export function writeFilesForTest(dir: string, files: Record<string, string | Buffer>) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
}

export interface SliceDef {
  seq: number;
  title: string;
  state: SliceState;
  parent: number | null;
  failureReason?: string;
  tasks: { title: string; state: TaskState }[];
  /** The slice's changes on its branch; none: no branch. */
  files?: Record<string, string>;
}

/** The four-slice run of the older specs: 1 (root, passed), 2 (under 1), 3 (under 1, skipped), 4 (root, passed). */
export const FOUR_SLICES = (secondPassed = false): SliceDef[] => [
  {
    seq: 1,
    title: 'Cart',
    state: 'passed',
    parent: null,
    tasks: [{ title: 'Add the cart', state: 'merged' }],
    files: { 'src/cart.ts': 'export const cart = 1;\n' },
  },
  {
    seq: 2,
    title: 'Checkout',
    state: secondPassed ? 'passed' : 'failed',
    parent: 1,
    tasks: [{ title: 'Add checkout', state: secondPassed ? 'merged' : 'not_done' }],
    files: {
      'src/checkout.ts': 'export const checkout = 1;\n',
      'node_modules/x/index.js': 'module.exports = 1;\n',
    },
  },
  {
    seq: 3,
    title: 'Coupons',
    state: 'skipped',
    parent: 1,
    tasks: [{ title: 'Add coupons', state: 'not_done' }],
  },
  {
    seq: 4,
    title: 'Receipts',
    state: 'passed',
    parent: null,
    tasks: [{ title: 'Add receipts', state: 'merged' }],
    files: { 'src/receipts.ts': 'export const receipts = 1;\n' },
  },
];

let n = 0;

export async function seedSlicedRun(
  deps: TestDeps,
  tmp: string,
  opts: { slices?: SliceDef[]; status?: RunStatus; title?: string } = {},
) {
  n++;
  const defs = opts.slices ?? FOUR_SLICES();
  const owner = `acme-sliced-${n}`;
  const gh = {
    id: 71_000 + n,
    login: `octo-sliced-${n}`,
    token: `gho_sliced_${n}_abcdefghij0123456789`,
  };
  deps.fakes.github.addUser(gh);
  const api = await deps.fakes.github.addRepo({
    owner,
    name: 'api',
    access: { [gh.login]: 'push' },
    files: { 'README.md': '# api\n' },
  });
  const [user] = await deps.db
    .insert(users)
    .values({ email: `sliced-${n}-${Date.now()}@test.dev`, passwordHash: 'x' })
    .returning();
  // Plenty of granted hours, so a counting run isn't stopped for lack of balance.
  await seedGrant(deps, user!.id, 1000 * 3_600_000);
  const enc = deps.crypto.encrypt(gh.token);
  await deps.db.insert(githubConnections).values({
    userId: user!.id,
    githubUserId: gh.id,
    githubLogin: gh.login,
    ciphertext: enc.ciphertext,
    encryptionKeyVersion: enc.keyVersion,
    scopes: ['repo'],
  });
  const [apiRow] = await deps.db
    .insert(repos)
    .values({ userId: user!.id, githubRepoId: api.id, fullName: api.fullName, isPrivate: true })
    .returning();
  const title = opts.title ?? 'Shop';
  const [run] = await deps.db
    .insert(runs)
    .values({
      userId: user!.id,
      title,
      prdText: `# ${title}\n\nA small shop.\n`,
      accessMode: 'api_key',
      autonomy: 'ask',
      taskApproval: false,
      strongModel: 'claude-opus-5-5',
      lightModel: 'claude-sonnet-5-5',
      limits: PLAN_LIMITS.free,
      status: opts.status ?? 'opening_prs',
    })
    .returning();
  const base = (await deps.fakes.github.branchSha(api.fullName, 'main'))!;
  const [rr] = await deps.db
    .insert(runRepos)
    .values({
      runId: run!.id,
      repoId: apiRow!.id,
      githubRepoId: api.id,
      fullName: api.fullName,
      position: 0,
      baseBranch: 'main',
      baseSha: base,
      finalBaseSha: base,
      headBranch: headBranchFor(run!.id),
      setupSource: 'saved',
    })
    .returning();
  /** The slice's branch in the bundle (the runner's, `gx/<run>-s<seq>` even for one slice). */
  const bundleRef = (seq: number) => sliceBranchFor(run!.id, seq);
  /** The slice's published branch: `gx/<run>` on a one-slice run. */
  const branch = (seq: number) =>
    defs.length === 1 ? headBranchFor(run!.id) : sliceBranchFor(run!.id, seq);
  const ids = new Map<number, string>();
  let taskSeq = 0;
  for (const d of defs) {
    const [row] = await deps.db
      .insert(slices)
      .values({
        runId: run!.id,
        seq: d.seq,
        title: d.title,
        summary: `${d.title} works.`,
        state: d.state,
        failureReason: d.failureReason ?? null,
        parentSliceId: d.parent === null ? null : ids.get(d.parent)!,
      })
      .returning();
    ids.set(d.seq, row!.id);
    await deps.db.insert(sliceRepos).values({
      sliceId: row!.id,
      runRepoId: rr!.id,
      headBranch: branch(d.seq),
      baseRef: d.parent === null ? 'main' : branch(d.parent),
    });
    for (const t of d.tasks) {
      taskSeq++;
      await deps.db.insert(tasks).values({
        runId: run!.id,
        seq: taskSeq,
        engineTaskId: `t${taskSeq}`,
        runRepoId: rr!.id,
        sliceId: row!.id,
        title: t.title,
        spec: 's',
        provider: 'anthropic',
        state: t.state,
      });
    }
  }
  await deps.db.insert(sandboxes).values({
    runId: run!.id,
    generation: 1,
    provider: 'local',
    runTokenHash: Buffer.from(`hash-sliced-${n}`),
    status: 'running',
  });

  const bare = join(deps.fakes.github.gitRoot, `${api.fullName}.git`);
  const work = join(tmp, `work-sliced-${n}`);
  await git(['clone', '--quiet', bare, work]);
  for (const d of defs) {
    if (!d.files) continue;
    const from = d.parent === null ? base : bundleRef(d.parent);
    await git(['checkout', '--quiet', '-B', bundleRef(d.seq), from], work);
    writeFilesForTest(work, d.files);
    await git(['add', '-A'], work);
    await git(['commit', '--quiet', '--allow-empty', '-m', `Work on slice ${d.seq}`], work);
  }
  /** The slice's own bundle (`^<base> <its branch>`), stored and `pending` as `slice_ready` leaves it. */
  const sliceBundle = async (seq: number) => {
    const f = join(tmp, `sliced-${n}-s${seq}.bundle`);
    await git(['bundle', 'create', '--quiet', f, `^${base}`, bundleRef(seq)], work);
    const k = `runs/${run!.id}/bundles/${rr!.id}-s${seq}.bundle`;
    await deps.store.put(k, readFileSync(f));
    await deps.db
      .update(sliceRepos)
      .set({ bundleKey: k, finalBaseSha: base, publishState: 'pending' })
      .where(and(eq(sliceRepos.sliceId, ids.get(seq)!), eq(sliceRepos.runRepoId, rr!.id)));
    // A passed slice publishes once its demo is in (R13): here it had nothing to show.
    if (defs.find((d) => d.seq === seq)?.state === 'passed')
      await deps.db
        .update(slices)
        .set({
          demo: {
            status: 'skipped',
            reason: 'nothing_to_show',
            detail: null,
            manifestKey: null,
            plan: null,
            videos: [],
            gifKey: null,
            api: [],
            cli: [],
            mocked: [],
            problems: [],
          },
        })
        .where(and(eq(slices.id, ids.get(seq)!), isNull(slices.demo)));
    return k;
  };
  /** The slice's checkpoint as its sandbox saves it: an archive with the clone's every branch. */
  const sliceCheckpoint = async (seq: number, mergedEngineTaskIds: string[]) => {
    const stage = `${work}-s${seq}-checkpoint`;
    mkdirSync(join(stage, 'bundles'), { recursive: true });
    writeFileSync(join(stage, 'state.json'), '{}');
    await git(['bundle', 'create', '--quiet', join(stage, 'bundles', `${rr!.id}.bundle`), '--branches'], work);
    await exec('tar', ['-czf', `${stage}.tar.gz`, '-C', stage, '.']);
    const k = `runs/${run!.id}/slices/${ids.get(seq)!}/checkpoint.tar.gz`;
    await deps.store.put(k, readFileSync(`${stage}.tar.gz`));
    await deps.db
      .update(slices)
      .set({ checkpointRef: k, checkpointMergedTaskIds: mergedEngineTaskIds })
      .where(eq(slices.id, ids.get(seq)!));
    return k;
  };
  const rev = (r: string) => git(['--git-dir', bare, 'rev-parse', r]).then((x) => x.trim());
  return {
    run: run!,
    user: user!,
    gh,
    api: api.fullName,
    base,
    rr: rr!,
    ids,
    bare,
    /** The clone with the slices' branches, for a slice that works on. */
    work,
    branch,
    bundleRef,
    sliceBundle,
    sliceCheckpoint,
    rev,
  };
}
