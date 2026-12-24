import { randomBytes } from 'node:crypto';
import {
  agentCredentials,
  escalations,
  githubConnections,
  questionBlocks,
  questions,
  repoSecrets,
  repoSetups,
  repos,
  runRepos,
  runs,
  sandboxes,
  sliceRepos,
  slices,
  taskDeps,
  tasks,
  users,
  withTx,
} from '@graph-execution-cloud/db';
import { fromApiId } from '@graph-execution-cloud/shared';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Deps } from '../src/deps.js';
import { createSandbox } from '../src/modules/sandboxes/jobs.js';
import { hashToken, newAgentToken, newRunToken } from '../src/modules/sandboxes/service.js';
import { seedGrant } from './usage.js';
import { PLAN_LIMITS } from '../src/modules/usage/limits.js';
import {
  createApiKey,
  mcpCall,
  signUpAndLogIn,
  type TestDeps,
} from './helpers.js';

let seedCounter = 0;

export const SEED_ANTHROPIC_KEY = 'sk-ant-api-seeded-secret-key-0123456789';
export const SEED_SECRET_VALUE = 'stripe-test-secret-value-42';
export const SEED_SETUP = { install: ['pnpm install'], test: ['pnpm test'] };

/**
 * Writes a run straight into the database (no MCP, no GitHub calls): a user with a GitHub
 * token and an Anthropic key, one repo with a test secret, an allowed host and a saved setup,
 * and a run in `starting` with that repo. It goes from hello (or the sign-in) straight to `setting_up`.
 */
export async function seedRun(
  deps: Deps,
  opts: {
    accessMode?: 'api_key' | 'subscription';
    status?: (typeof runs.$inferInsert)['status'];
    /** `codex`: a Codex run, on Codex models. */
    provider?: 'claude' | 'codex';
  } = {},
) {
  const n = ++seedCounter;
  const tag = randomBytes(4).toString('hex');
  const githubToken = `gho_seeded_${tag}_${n}_abcdefghij`;
  const [user] = await deps.db
    .insert(users)
    .values({ email: `seed-${tag}-${n}@test.dev`, passwordHash: 'x' })
    .returning();
  // Plenty of granted hours, so a counting run isn't stopped for lack of balance.
  await seedGrant(deps, user!.id, 1000 * 3_600_000);
  const gh = deps.crypto.encrypt(githubToken);
  await deps.db.insert(githubConnections).values({
    userId: user!.id,
    githubUserId: 900_000 + n,
    githubLogin: `seed-${tag}`,
    ciphertext: gh.ciphertext,
    encryptionKeyVersion: gh.keyVersion,
    scopes: ['repo'],
  });
  const ak = deps.crypto.encrypt(
    JSON.stringify({ api_key: SEED_ANTHROPIC_KEY }),
  );
  await deps.db.insert(agentCredentials).values({
    userId: user!.id,
    provider: 'anthropic',
    ciphertext: ak.ciphertext,
    encryptionKeyVersion: ak.keyVersion,
    hint: '6789',
  });
  const [repo] = await deps.db
    .insert(repos)
    .values({
      userId: user!.id,
      githubRepoId: 800_000 + n,
      fullName: `acme-${tag}/api`,
      isPrivate: true,
      allowedHosts: ['registry.example.com'],
    })
    .returning();
  const sec = deps.crypto.encrypt(SEED_SECRET_VALUE);
  await deps.db.insert(repoSecrets).values({
    repoId: repo!.id,
    name: 'STRIPE_TEST_KEY',
    ciphertext: sec.ciphertext,
    encryptionKeyVersion: sec.keyVersion,
  });
  await deps.db
    .insert(repoSetups)
    .values({ repoId: repo!.id, spec: SEED_SETUP, specVersion: 1 });

  const [run] = await deps.db
    .insert(runs)
    .values({
      userId: user!.id,
      title: 'Seeded run',
      prdText: '# Seeded run\n\n## Do it',
      accessMode: opts.accessMode ?? 'api_key',
      autonomy: 'ask',
      taskApproval: false,
      provider: opts.provider ?? 'claude',
      strongModel:
        opts.provider === 'codex' ? 'gpt-6.2-sol' : 'claude-opus-5-5',
      lightModel: opts.provider === 'codex' ? 'gpt-6-luna' : 'claude-sonnet-5-5',
      limits: PLAN_LIMITS.free,
      status: opts.status ?? 'starting',
    })
    .returning();
  const [runRepo] = await deps.db
    .insert(runRepos)
    .values({
      runId: run!.id,
      repoId: repo!.id,
      githubRepoId: repo!.githubRepoId,
      fullName: repo!.fullName,
      position: 0,
      baseBranch: 'main',
      baseSha: 'a'.repeat(40),
      headBranch: `gx/run_${run!.id.replace(/-/g, '')}`,
    })
    .returning();
  return {
    user: user!,
    run: run!,
    repo: repo!,
    runRepo: runRepo!,
    githubToken,
  };
}

/** Inserts a sandbox row with a known run token (as `create_sandbox` would, without the provider). */
export async function seedSandbox(
  deps: Deps,
  runId: string,
  opts: {
    generation?: number;
    status?: (typeof sandboxes.$inferInsert)['status'];
    /** A slice or demo sandbox, with its slice. */
    job?: 'main' | 'slice' | 'demo';
    sliceId?: string;
    stepDeadlineAt?: Date;
    /** Default: 0, or for a demo sandbox its attempt − 1 (`generation − 1`), as `scheduleDemo` sets it. */
    restarts?: number;
  } = {},
) {
  const token = newRunToken();
  const agentToken = newAgentToken();
  const values = {
    runId,
    generation: opts.generation ?? 1,
    job: opts.job ?? 'main',
    sliceId: opts.sliceId ?? null,
    stepDeadlineAt: opts.stepDeadlineAt ?? null,
    restarts: opts.restarts ?? (opts.job === 'demo' ? (opts.generation ?? 1) - 1 : 0),
    provider: 'local',
    runTokenHash: hashToken(token),
    agentTokenHash: hashToken(agentToken),
    status: opts.status ?? 'creating',
    providerSandboxId: `test-${randomBytes(6).toString('hex')}`,
    // On `deps.clock`, as the create_sandbox job stamps it.
    createdAt: deps.clock.now(),
  } satisfies typeof sandboxes.$inferInsert;
  // The row may exist already: a granted sandbox request inserts it (`start_run`'s first one).
  const set = {
    stepDeadlineAt: values.stepDeadlineAt,
    restarts: values.restarts,
    provider: values.provider,
    runTokenHash: values.runTokenHash,
    agentTokenHash: values.agentTokenHash,
    status: values.status,
    providerSandboxId: values.providerSandboxId,
    createdAt: values.createdAt,
  };
  const [sandbox] = await deps.db
    .insert(sandboxes)
    .values(values)
    .onConflictDoUpdate({
      target: [sandboxes.runId, sandboxes.job, sandboxes.sliceId, sandboxes.generation],
      set,
    })
    .returning();
  return { sandbox: sandbox!, token, agentToken };
}

/** Runs `create_sandbox` and returns the row. */
export async function createSandboxNow(
  deps: Deps,
  runId: string,
  generation = 1,
) {
  await createSandbox({ runId, generation }, deps);
  const [row] = await deps.db
    .select()
    .from(sandboxes)
    .where(
      and(eq(sandboxes.runId, runId), eq(sandboxes.generation, generation)),
    );
  return row;
}

export { withTx };

/**
 * Turns a started run into one that can be continued (PRD 6.8): three tasks in a chain
 * (1 merged, 2 escalated and dropped, 3 dropped), an `expired` escalation question on task 2
 * blocking 2 and 3, a PR on the run's branch, a checkpoint, and the run ended `status`.
 */
export async function seedEndedRun(
  deps: Deps,
  runId: string,
  opts: {
    status?: 'partial' | 'cancelled' | 'failed' | 'done';
    checkpointRef?: string | null;
    purged?: boolean;
  } = {},
) {
  const [runRepo] = await deps.db
    .select()
    .from(runRepos)
    .where(eq(runRepos.runId, runId));
  const now = deps.clock.now();
  const insertTask = async (
    seq: number,
    state: (typeof tasks.$inferInsert)['state'],
  ) => {
    const [row] = await deps.db
      .insert(tasks)
      .values({
        runId,
        seq,
        engineTaskId: `t${seq}`,
        runRepoId: runRepo!.id,
        title: `Task ${seq}`,
        spec: `Spec ${seq}`,
        provider: 'anthropic',
        state,
        attempt: 2,
        summary: state === 'merged' ? `Did ${seq}` : null,
        linesAdded: state === 'merged' ? 10 : 0,
        startedAt: now,
      })
      .returning();
    return row!;
  };
  const t1 = await insertTask(1, 'merged');
  const t2 = await insertTask(2, 'dropped');
  const t3 = await insertTask(3, 'dropped');
  await deps.db.insert(taskDeps).values([
    { taskId: t2.id, dependsOnId: t1.id },
    { taskId: t3.id, dependsOnId: t2.id },
  ]);
  const [esc] = await deps.db
    .insert(escalations)
    .values({
      runId,
      taskId: t2.id,
      category: 'spec',
      reason: 'The spec and the code disagree.',
      status: 'dropped',
    })
    .returning();
  const [question] = await deps.db
    .insert(questions)
    .values({
      runId,
      kind: 'escalation',
      escalationId: esc!.id,
      prompt: 'Which API version?',
      reason: 'The spec says v2, the code uses v1.',
      options: [
        {
          id: 'a',
          label: 'Keep v1',
          detail: 'Change nothing.',
          recommended: true,
        },
        {
          id: 'b',
          label: 'Move to v2',
          detail: 'Use the v2 endpoints.',
          recommended: false,
        },
      ],
      recommendationReason: 'Smaller change.',
      status: 'expired',
      expiresAt: now,
    })
    .returning();
  await deps.db.insert(questionBlocks).values([
    { questionId: question!.id, taskId: t2.id },
    { questionId: question!.id, taskId: t3.id },
  ]);
  await deps.db
    .update(runRepos)
    .set({
      prNumber: 7,
      prUrl: `https://github.test/${runRepo!.fullName}/pull/7`,
      prState: 'draft',
      setupSource: 'saved',
    })
    .where(eq(runRepos.id, runRepo!.id));
  await deps.db
    .update(runs)
    .set({
      status: opts.status ?? 'partial',
      endReason:
        (opts.status ?? 'partial') === 'partial' ? 'question_expired' : null,
      endedAt: now,
      checkpointRef:
        opts.checkpointRef === undefined
          ? `runs/${runId}/checkpoint.tar.gz`
          : opts.checkpointRef,
      purgedAt: opts.purged ? now : null,
    })
    .where(eq(runs.id, runId));
  return {
    runRepo: runRepo!,
    tasks: [t1, t2, t3],
    escalation: esc!,
    question: question!,
  };
}

/**
 * Makes a run seeded by `seedEndedRun` the partial run of the failing forest (stacked-slices PRD
 * §7.9): slice 1 `failed` (task 1 merged, its `must` case TP-1 fails, draft PR #7), slice 2
 * `passed` (task 2 merged, Ready PR #8, a demo), slice 3 on slice 1 `skipped` (task 3 not done, no
 * PR).
 */
export async function seedSlicedSource(
  deps: Deps,
  runId: string,
  seeded: Awaited<ReturnType<typeof seedEndedRun>>,
) {
  const [t1, t2, t3] = seeded.tasks;
  const rr = seeded.runRepo;
  const branch = (seq: number) => `${rr.headBranch}-s${seq}`;
  const insert = async (
    seq: number,
    title: string,
    state: 'failed' | 'passed' | 'skipped',
    parentSliceId: string | null = null,
  ) =>
    (
      await deps.db
        .insert(slices)
        .values({
          runId,
          seq,
          title,
          summary: `${title} works.`,
          state,
          parentSliceId,
          demo:
            state === 'passed'
              ? {
                  status: 'skipped',
                  reason: 'nothing_to_show',
                  detail: 'Nothing to show.',
                  manifestKey: null,
                  plan: null,
                  videos: [],
                  gifKey: null,
                  api: [],
                  cli: [],
                  mocked: [],
                  problems: [],
                }
              : null,
          demoGifToken: state === 'passed' ? `tok-${runId}-${seq}` : null,
        })
        .returning()
    )[0]!;
  const s1 = await insert(1, 'Cart', 'failed');
  const s2 = await insert(2, 'Receipts', 'passed');
  const s3 = await insert(3, 'Checkout', 'skipped', s1.id);
  await deps.db.insert(sliceRepos).values([
    {
      sliceId: s1.id,
      runRepoId: rr.id,
      headBranch: branch(1),
      baseRef: rr.baseBranch,
      prNumber: 7,
      prUrl: `https://github.test/${rr.fullName}/pull/7`,
      prState: 'draft',
      pushedSha: 'a'.repeat(40),
      notDoneReason: 'Test case TP-1 failed: Cart works (Got 500)',
    },
    {
      sliceId: s2.id,
      runRepoId: rr.id,
      headBranch: branch(2),
      baseRef: rr.baseBranch,
      prNumber: 8,
      prUrl: `https://github.test/${rr.fullName}/pull/8`,
      prState: 'ready',
      pushedSha: 'b'.repeat(40),
      engineGraph: { nodes: [], edges: [] },
    },
    {
      sliceId: s3.id,
      runRepoId: rr.id,
      headBranch: branch(3),
      baseRef: branch(1),
      notDoneReason: "Slice 1 didn't finish.",
    },
  ]);
  await deps.db.update(tasks).set({ sliceId: s1.id }).where(eq(tasks.id, t1!.id));
  await deps.db
    .update(tasks)
    .set({ sliceId: s2.id, state: 'merged' })
    .where(eq(tasks.id, t2!.id));
  await deps.db
    .update(tasks)
    .set({ sliceId: s3.id, state: 'not_done' })
    .where(eq(tasks.id, t3!.id));
  // Task 2 is slice 2's: it doesn't depend on slice 1's task.
  await deps.db.delete(taskDeps).where(eq(taskDeps.taskId, t2!.id));
  await deps.db
    .update(runs)
    .set({
      testPlan: {
        passed: 1,
        failed: 1,
        blocked: 1,
        cases: [
          { id: 'TP-1', title: 'Cart works', repo: rr.fullName, verdict: 'fail', note: 'Got 500', slice: 1 },
          { id: 'TP-2', title: 'Receipts work', repo: rr.fullName, verdict: 'pass', slice: 2 },
          { id: 'TP-3', title: 'Checkout works', repo: rr.fullName, verdict: 'blocked', slice: 3 },
        ],
      },
    })
    .where(eq(runs.id, runId));
  await deps.db
    .update(runRepos)
    .set({ notDoneReason: 'Test case TP-1 failed: Cart works (Got 500)' })
    .where(eq(runRepos.id, rr.id));
  return { slices: [s1, s2, s3] };
}

let connectedCounter = 0;

/**
 * A verified user with an API key and a GitHub connection, who can push to `<owner>/api` on the
 * fake GitHub (connected to gx Cloud), and a run started on it through MCP `start_run`.
 */
export async function connectedUserWithRun(
  app: FastifyInstance,
  deps: TestDeps,
  prd = '# Add audit log\n\nRecord every change.',
) {
  const id = 61_000 + ++connectedCounter;
  const gh = {
    id,
    login: `octo-c${id}`,
    token: `gho_connected_${id}_abcdefghij`,
  };
  deps.fakes.github.addUser(gh);
  const api = await deps.fakes.github.addRepo({
    owner: `acme-c${id}`,
    name: 'api',
    access: { [gh.login]: 'push' },
  });
  const { cookie, userId } = await signUpAndLogIn(app, deps);
  const { key } = await createApiKey(app, cookie);
  const { ciphertext, keyVersion } = deps.crypto.encrypt(gh.token);
  await deps.db.insert(githubConnections).values({
    userId,
    githubUserId: gh.id,
    githubLogin: gh.login,
    ciphertext,
    encryptionKeyVersion: keyVersion,
    scopes: ['repo'],
  });
  await deps.db.insert(repos).values({
    userId,
    githubRepoId: api.id,
    fullName: api.fullName,
    isPrivate: true,
  });
  const res = await mcpCall(app, key, 'start_run', {
    prd,
    repos: [{ fullName: api.fullName }],
    accessMode: 'subscription',
  });
  const apiId = res.result.structuredContent.run.id as string;
  return {
    cookie,
    userId,
    key,
    repo: api.fullName,
    apiId,
    runId: fromApiId('run', apiId),
  };
}
